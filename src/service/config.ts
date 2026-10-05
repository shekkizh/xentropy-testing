/** Resolve Sandbox authentication without treating Vercel's project metadata as
 * an incomplete explicit token when OIDC authentication is available. */
export function serviceSandboxAuthentication(env: NodeJS.ProcessEnv = process.env) {
  const token = env.VERCEL_TOKEN?.trim();
  const teamId = env.VERCEL_TEAM_ID?.trim();
  const projectId = env.VERCEL_PROJECT_ID?.trim();
  const oidc = env.VERCEL_OIDC_TOKEN?.trim();
  if ((token && (!teamId || !projectId)) || (!token && !oidc && (teamId || projectId))) {
    throw new Error('External Sandbox authentication requires VERCEL_TOKEN, VERCEL_TEAM_ID, and VERCEL_PROJECT_ID together; without an explicit token, use VERCEL_OIDC_TOKEN.');
  }
  const sandboxCredentials = token && teamId && projectId ? { token, teamId, projectId } : undefined;
  const sandboxAvailable = env.XENTROPY_HOSTED_SANDBOX === 'vercel' && Boolean(sandboxCredentials || oidc);
  return { sandboxCredentials, sandboxAvailable };
}
