/** Development hooks (fault injection, object-table wipes) exist only when the
 * Worker runs with the explicit var ENVIRONMENT=dev, and always need the admin
 * token. Deployments without that var cannot enable them. */
export function devHooksEnabled(env: { ENVIRONMENT?: string }): boolean {
  return (env as { ENVIRONMENT?: unknown }).ENVIRONMENT === "dev";
}
