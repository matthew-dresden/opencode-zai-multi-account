// Shared test helper (a plain module, not a test file): scoped process.env
// overrides that can never leak across tests.

// Runs fn with exactly the given env overrides (null = unset), then restores
// every touched variable to its prior state - deleting it when it was unset
// before - even when fn throws or rejects. Returns fn's result.
export async function withEnv(overrides, fn) {
  const prev = {}
  for (const key of Object.keys(overrides)) prev[key] = process.env[key]
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) delete process.env[key]
      else process.env[key] = value
    }
    return await fn()
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}
