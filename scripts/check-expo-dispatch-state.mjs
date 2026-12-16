const token = process.env.GITHUB_TOKEN;
const repository = process.env.GITHUB_REPOSITORY;
const commit = process.env.DEPLOYED_COMMIT;

function fail(message) {
  console.error(`Expo dispatch state check failed: ${message}`);
  process.exit(1);
}

if (!token) fail("GITHUB_TOKEN is required.");
if (!repository || !/^[^/]+\/[^/]+$/.test(repository)) fail("GITHUB_REPOSITORY is invalid.");
if (!commit || !/^[0-9a-f]{40}$/i.test(commit)) fail("DEPLOYED_COMMIT must be the exact 40-character deployed commit SHA.");

const artifactName = `expo-dispatch-reservation-${commit.toLowerCase()}`;
const response = await fetch(
  `https://api.github.com/repos/${repository}/actions/artifacts?name=${encodeURIComponent(artifactName)}&per_page=100`,
  {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  },
);

if (!response.ok) fail(`GitHub artifact state returned HTTP ${response.status}; dispatch is blocked.`);
const payload = await response.json();
if (!Array.isArray(payload.artifacts)) fail("GitHub artifact state response was invalid; dispatch is blocked.");

if (payload.artifacts.some((artifact) => artifact.name === artifactName && artifact.expired !== true)) {
  console.error(`An Expo dispatch reservation already exists for ${commit}; dispatch is blocked to prevent duplication.`);
  process.exit(2);
}

console.log(`No existing Expo dispatch reservation found for ${commit}.`);
