export function parsePort(value, fallback = 3000) {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return fallback
  const port = Number(value)
  return port >= 1 && port <= 65535 ? port : fallback
}
