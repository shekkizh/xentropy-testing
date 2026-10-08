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

/** The service defaults to the benchmarked Eve/Gateway path; Codex remains explicit. */
export function servicePreparationConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const preparationProvider = env.XENTROPY_SERVICE_AGENT ?? 'eve';
  if (preparationProvider !== 'eve' && preparationProvider !== 'codex') throw new Error('XENTROPY_SERVICE_AGENT must be eve or codex.');
  const model = preparationProvider === 'eve' ? (env.XENTROPY_EVE_MODEL ?? 'zai/glm-5.3-flash') : (env.CODEX_MODEL ?? '');
  const allowedModels = (env.XENTROPY_SERVICE_MODELS ?? model).split(',').map(value => value.trim()).filter(Boolean);
  return { preparationProvider: preparationProvider as 'eve' | 'codex', allowedModels, gatewayApiKey: env.AI_GATEWAY_API_KEY, apiKey: env.CODEX_API_KEY };
}


/** Remote authentication is exclusively Clerk when any Clerk key is configured. */
export function serviceClerkConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const publishableKey = env.CLERK_PUBLISHABLE_KEY?.trim() || env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim();
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  const jwtKey = env.CLERK_JWT_KEY?.trim()?.replace(/\\n/g, '\n');
  const authorizedParties = (env.XENTROPY_CLERK_AUTHORIZED_PARTIES ?? env.XENTROPY_SERVICE_BROWSER_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean);
  const configured = ['CLERK_PUBLISHABLE_KEY', 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'CLERK_SECRET_KEY', 'CLERK_JWT_KEY', 'XENTROPY_CLERK_AUTHORIZED_PARTIES'].some(key => env[key] !== undefined);
  if (!configured) return undefined;
  if (!publishableKey || !secretKey) throw new Error('Configured Clerk authentication requires a publishable key and a secret key.');
  if (!authorizedParties.length) throw new Error('Configured Clerk authentication requires XENTROPY_CLERK_AUTHORIZED_PARTIES or XENTROPY_SERVICE_BROWSER_ORIGINS.');
  return { publishableKey, secretKey, jwtKey, authorizedParties, allowLocalOrigins: env.XENTROPY_SERVICE_ALLOW_LOCAL_ORIGINS === '1' };
}

export function serviceDatabaseConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const configured = env.DATABASE_URL_UNPOOLED !== undefined || env.DATABASE_URL !== undefined;
  if (!configured) return undefined;
  const databaseUrl = (env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL)?.trim();
  if (!databaseUrl) throw new Error('Configured database storage requires a nonempty DATABASE_URL.');
  return databaseUrl;
}

export function serviceAgentApprovalConfiguration(env: NodeJS.ProcessEnv = process.env) {
  if (env.XENTROPY_AGENT_APPROVAL_ORIGIN === undefined) return undefined;
  const origin = env.XENTROPY_AGENT_APPROVAL_ORIGIN.trim();
  if (!origin) throw new Error('Configured agent approval requires a nonempty XENTROPY_AGENT_APPROVAL_ORIGIN.');
  return origin;
}
