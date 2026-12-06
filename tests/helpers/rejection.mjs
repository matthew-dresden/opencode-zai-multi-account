// Shared test helper (a plain module, not a test file): returns the error a
// promise rejects with, failing the test when it resolves instead.
import assert from "node:assert/strict"

export async function rejectionOf(promise) {
  let outcome
  try {
    outcome = { value: await promise }
  } catch (err) {
    return err
  }
  return assert.fail(`expected a rejection, but it resolved with ${JSON.stringify(outcome.value)}`)
}
