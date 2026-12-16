// DOCUMENTS contains operational uploads and installation assets. Historical
// recovery prefixes remain protected even though application recovery is gone.
export function isOperationalDocument(key: string) {
  return !key.startsWith("backups/") && !key.startsWith("recovery-v1/") &&
    !/^releases\/mobile\/(?:metadata\.json|staging-v\d+\.json|(?:g2c-construction|tavattam-tracking)-(?:latest|v\d+)\.apk)$/.test(key);
}
