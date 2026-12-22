export function isConfiguredAdmin(userId: string) {
  return process.env.TIMEY_FACTORY_ADMIN_IDS?.split(',').some((id) => id.trim() === userId) ?? false;
}
