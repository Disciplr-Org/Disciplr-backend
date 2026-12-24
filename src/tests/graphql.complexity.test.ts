import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import {
  GraphQLInt,
  GraphQLList,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  parse,
  validate,
} from 'graphql'
import { graphqlCostRule } from '../routes/graphqlCost.js'

const ValidationType = new GraphQLObjectType({
  name: 'Validation',
  fields: { id: { type: GraphQLString } },
})

const MilestoneType = new GraphQLObjectType({
  name: 'Milestone',
  fields: { validations: { type: new GraphQLList(ValidationType) } },
})

const VaultType = new GraphQLObjectType({
  name: 'Vault',
  fields: { milestones: { type: new GraphQLList(MilestoneType) } },
})

const VaultEdgeType = new GraphQLObjectType({
  name: 'VaultEdge',
  fields: { node: { type: VaultType } },
})

const VaultConnectionType = new GraphQLObjectType({
  name: 'VaultConnection',
  fields: { edges: { type: new GraphQLList(VaultEdgeType) } },
})

const QueryType = new GraphQLObjectType({
  name: 'Query',
  fields: {
    vaults: {
      type: VaultConnectionType,
      args: { limit: { type: GraphQLInt } },
    },
    vault: {
      type: VaultType,
      args: { id: { type: GraphQLString } },
    },
  },
})

const schema = new GraphQLSchema({ query: QueryType })
const savedEnvironment = {
  nodeEnv: process.env.NODE_ENV,
  maxCost: process.env.GRAPHQL_MAX_COST,
  maxAliases: process.env.GRAPHQL_MAX_ALIASES,
  maxRootFields: process.env.GRAPHQL_MAX_ROOT_FIELDS,
  introspection: process.env.GRAPHQL_INTROSPECTION,
}

const validateQuery = (source: string) => validate(schema, parse(source), [graphqlCostRule])

beforeEach(() => {
  process.env.NODE_ENV = 'test'
  delete process.env.GRAPHQL_MAX_COST
  delete process.env.GRAPHQL_MAX_ALIASES
  delete process.env.GRAPHQL_MAX_ROOT_FIELDS
  delete process.env.GRAPHQL_INTROSPECTION
})

afterEach(() => {
  if (savedEnvironment.nodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = savedEnvironment.nodeEnv
  if (savedEnvironment.maxCost === undefined) delete process.env.GRAPHQL_MAX_COST
  else process.env.GRAPHQL_MAX_COST = savedEnvironment.maxCost
  if (savedEnvironment.maxAliases === undefined) delete process.env.GRAPHQL_MAX_ALIASES
  else process.env.GRAPHQL_MAX_ALIASES = savedEnvironment.maxAliases
  if (savedEnvironment.maxRootFields === undefined) delete process.env.GRAPHQL_MAX_ROOT_FIELDS
  else process.env.GRAPHQL_MAX_ROOT_FIELDS = savedEnvironment.maxRootFields
  if (savedEnvironment.introspection === undefined) delete process.env.GRAPHQL_INTROSPECTION
  else process.env.GRAPHQL_INTROSPECTION = savedEnvironment.introspection
})

describe('GraphQL complexity validation', () => {
  it('allows a normal vaults query with limit 20', () => {
    process.env.NODE_ENV = 'test'

    const errors = validateQuery(`
      query {
        vaults(limit: 20) { edges { node { id } } }
      }
    `)

    expect(errors).toHaveLength(0)
  })

  it('rejects queries with more than 10 aliased fields in a selection set', () => {
    process.env.NODE_ENV = 'test'
    const aliases = Array.from({ length: 15 }, (_, index) =>
      `id${index}: id`,
    ).join('\n')

    const errors = validateQuery(`query { vault(id: "vault-1") { ${aliases} } }`)

    expect(errors[0]?.extensions.code).toBe('QUERY_TOO_COMPLEX')
  })

  it('rejects list queries whose nested cost exceeds the configured budget', () => {
    const errors = validateQuery(`
      query {
        vaults(limit: 100) {
          edges { node { milestones { validations { id } } } }
        }
      }
    `)

    expect(errors[0]?.extensions.code).toBe('QUERY_TOO_COMPLEX')
  })

  it('uses the configured query cost budget', () => {
    process.env.GRAPHQL_MAX_COST = '10'

    const errors = validateQuery(`
      query {
        vaults(limit: 20) { edges { node { id } } }
      }
    `)

    expect(errors[0]?.extensions.code).toBe('QUERY_TOO_COMPLEX')
  })

  it('rejects queries exceeding the root-field cap', () => {
    process.env.NODE_ENV = 'test'
    const fields = Array.from({ length: 11 }, (_, index) =>
      `vault${index}: vault(id: "vault-${index}") { id }`,
    ).join('\n')

    const errors = validateQuery(`query { ${fields} }`)

    expect(errors[0]?.extensions.code).toBe('QUERY_TOO_COMPLEX')
  })

  it('blocks introspection in production unless explicitly enabled', () => {
    process.env.NODE_ENV = 'production'

    const errors = validateQuery('{ __schema { queryType { name } } }')

    expect(errors[0]?.extensions.code).toBe('GRAPHQL_INTROSPECTION_DISABLED')
  })

  it('allows introspection in production when explicitly enabled', () => {
    process.env.NODE_ENV = 'production'
    process.env.GRAPHQL_INTROSPECTION = 'true'

    const errors = validateQuery('{ __schema { queryType { name } } }')

    expect(errors).toHaveLength(0)
  })
})
