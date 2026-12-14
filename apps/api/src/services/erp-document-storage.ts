// DOCUMENTS contains both operational uploads and these installation assets.
// BACKUPS is a separate binding and is never a cleanup target.
export function isOperationalDocument(key: string) {
  return !key.startsWith("backups/") && !key.startsWith("recovery-v1/") &&
    !/^releases\/mobile\/(?:metadata\.json|staging-v\d+\.json|(?:g2c-construction|tavattam-tracking)-(?:latest|v\d+)\.apk)$/.test(key);
}
