import {
  GraphQLError,
  getNamedType,
  isInterfaceType,
  isListType,
  isObjectType,
  isNonNullType,
  isUnionType,
  visit,
  type ASTVisitor,
  type FragmentDefinitionNode,
  type GraphQLCompositeType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type ValidationRule,
} from 'graphql'

const DEFAULT_LIST_LIMIT = 20
const MAX_VAULTS_LIMIT = 100

const readPositiveInteger = (name: string, fallback: number): number => {
  const value = process.env[name]
  if (!value || !/^[1-9]\d*$/.test(value)) return fallback

  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : fallback
}

const getCompositeType = (typeName: string | undefined, schema: GraphQLSchema) => {
  if (!typeName) return undefined

  const type = schema.getType(typeName)
  return type && (isObjectType(type) || isInterfaceType(type) || isUnionType(type))
    ? type
    : undefined
}

const getField = (
  parentType: GraphQLCompositeType | undefined,
  fieldName: string,
) => {
  if (!parentType || (!isObjectType(parentType) && !isInterfaceType(parentType))) {
    return undefined
  }

  return parentType.getFields()[fieldName]
}

export const graphqlCostRule: ValidationRule = (context) => {
  const schema = context.getSchema()
  const document = context.getDocument()

  return {
    Document() {
      const maxCost = readPositiveInteger('GRAPHQL_MAX_COST', 1000)
      const maxAliases = readPositiveInteger('GRAPHQL_MAX_ALIASES', 10)
      const maxRootFields = readPositiveInteger('GRAPHQL_MAX_ROOT_FIELDS', 10)
      const fragments = new Map<string, FragmentDefinitionNode>()
      const operations: OperationDefinitionNode[] = []
      let introspectionField: string | undefined

      visit(document, {
        OperationDefinition(node) {
          operations.push(node)
        },
        FragmentDefinition(node) {
          fragments.set(node.name.value, node)
        },
        Field(node) {
          if (node.name.value === '__schema' || node.name.value === '__type') {
            introspectionField = node.name.value
          }
        },
      })

      if (
        process.env.NODE_ENV === 'production' &&
        process.env.GRAPHQL_INTROSPECTION !== 'true' &&
        introspectionField
      ) {
        context.reportError(new GraphQLError(
          `GraphQL introspection field "${introspectionField}" is disabled in production`,
          { extensions: { code: 'GRAPHQL_INTROSPECTION_DISABLED' } },
        ))
        return
      }

      const countRootFields = (
        selectionSet: SelectionSetNode,
        fragmentStack = new Set<string>(),
      ): number => selectionSet.selections.reduce((count, selection) => {
        if (selection.kind === 'Field') return count + 1
        if (selection.kind === 'InlineFragment') {
          return count + countRootFields(selection.selectionSet, fragmentStack)
        }

        const name = selection.name.value
        const fragment = fragments.get(name)
        if (!fragment || fragmentStack.has(name)) return count

        fragmentStack.add(name)
        const fragmentCount = countRootFields(fragment.selectionSet, fragmentStack)
        fragmentStack.delete(name)
        return count + fragmentCount
      }, 0)

      const hasTooManyAliases = (
        selectionSet: SelectionSetNode,
        fragmentStack = new Set<string>(),
      ): boolean => {
        const aliasCount = selectionSet.selections.filter(
          selection => selection.kind === 'Field' && selection.alias !== undefined,
        ).length
        if (aliasCount > maxAliases) return true

        return selectionSet.selections.some((selection) => {
          if (selection.kind === 'Field') {
            return selection.selectionSet
              ? hasTooManyAliases(selection.selectionSet, fragmentStack)
              : false
          }
          if (selection.kind === 'InlineFragment') {
            return hasTooManyAliases(selection.selectionSet, fragmentStack)
          }

          const name = selection.name.value
          const fragment = fragments.get(name)
          if (!fragment || fragmentStack.has(name)) return false

          fragmentStack.add(name)
          const exceeded = hasTooManyAliases(fragment.selectionSet, fragmentStack)
          fragmentStack.delete(name)
          return exceeded
        })
      }

      const operationCost = (
        selectionSet: SelectionSetNode,
        parentType: GraphQLCompositeType | undefined,
        fragmentStack: Set<string>,
        variableDefaults: Map<string, number>,
      ): number => selectionSet.selections.reduce((total, selection) => {
        if (selection.kind === 'Field') {
          const field = getField(parentType, selection.name.value)
          const fieldType = field?.type
          const namedType = fieldType ? getNamedType(fieldType) : undefined
          const childType = namedType &&
            (isObjectType(namedType) || isInterfaceType(namedType))
            ? namedType
            : undefined
          const childCost = selection.selectionSet
            ? operationCost(selection.selectionSet, childType, fragmentStack, variableDefaults)
            : 1

          const limitArgument = selection.arguments?.find(
            argument => argument.name.value === 'limit',
          )
          const isListField = fieldType &&
            isListType(isNonNullType(fieldType) ? fieldType.ofType : fieldType)
          if (isListField || limitArgument) {
            let limit = DEFAULT_LIST_LIMIT
            if (limitArgument?.value.kind === 'IntValue') {
              limit = Number.parseInt(limitArgument.value.value, 10)
            } else if (limitArgument?.value.kind === 'Variable') {
              limit = variableDefaults.get(limitArgument.value.name.value) ?? MAX_VAULTS_LIMIT
            }

            const effectiveLimit = Math.max(1, Math.min(limit, MAX_VAULTS_LIMIT))
            return total + effectiveLimit * childCost
          }

          return total + childCost
        }

        if (selection.kind === 'InlineFragment') {
          const typeName = selection.typeCondition?.name.value
          const fragmentType = getCompositeType(typeName, schema) ?? parentType
          return total + operationCost(
            selection.selectionSet,
            fragmentType,
            fragmentStack,
            variableDefaults,
          )
        }

        const name = selection.name.value
        const fragment = fragments.get(name)
        if (!fragment || fragmentStack.has(name)) return total

        fragmentStack.add(name)
        const fragmentType = getCompositeType(fragment.typeCondition.name.value, schema) ?? parentType
        const cost = operationCost(
          fragment.selectionSet,
          fragmentType,
          fragmentStack,
          variableDefaults,
        )
        fragmentStack.delete(name)
        return total + cost
      }, 0)

      for (const operation of operations) {
        const rootType = operation.operation === 'query'
          ? schema.getQueryType()
          : operation.operation === 'mutation'
            ? schema.getMutationType()
            : schema.getSubscriptionType()
        const rootFields = countRootFields(operation.selectionSet)

        if (rootFields > maxRootFields) {
          context.reportError(new GraphQLError(
            `Query has ${rootFields} root fields; the maximum is ${maxRootFields}`,
            { nodes: operation, extensions: { code: 'QUERY_TOO_COMPLEX' } },
          ))
          continue
        }

        if (hasTooManyAliases(operation.selectionSet)) {
          context.reportError(new GraphQLError(
            `A selection set exceeds the maximum of ${maxAliases} aliases`,
            { nodes: operation, extensions: { code: 'QUERY_TOO_COMPLEX' } },
          ))
          continue
        }

        const variableDefaults = new Map<string, number>()
        for (const variable of operation.variableDefinitions ?? []) {
          if (variable.defaultValue?.kind === 'IntValue') {
            variableDefaults.set(
              variable.variable.name.value,
              Number.parseInt(variable.defaultValue.value, 10),
            )
          }
        }

        const cost = operationCost(
          operation.selectionSet,
          rootType ?? undefined,
          new Set(),
          variableDefaults,
        )
        if (cost > maxCost) {
          context.reportError(new GraphQLError(
            `Query cost ${cost} exceeds the maximum of ${maxCost}`,
            { nodes: operation, extensions: { code: 'QUERY_TOO_COMPLEX' } },
          ))
        }
      }
    },
  } satisfies ASTVisitor
}
