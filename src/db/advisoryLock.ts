export function jobNameToAdvisoryLockKey(jobName: string): [number, number] {
  let h1 = 0xdeadbeef
  let h2 = 0xcafebabe
  for (let i = 0; i < jobName.length; i++) {
    h1 = Math.imul(31, h1) + jobName.charCodeAt(i)
    h2 = Math.imul(17, h2) + jobName.charCodeAt(i)
  }
  return [h1 | 0, h2 | 0]
}
