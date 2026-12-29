import { isEnvFlagEnabled } from "./env-flag";

// Deployment-only. All API replicas and trusted runner processes must agree.
export const isolatedContext = () => isEnvFlagEnabled("SESSION_GROUP_CONTEXT", false);
