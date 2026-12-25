#!/usr/bin/env node

const fs = require('fs');
const { validateReleaseInputs } = require('./validate-release-inputs.cjs');

const VERSION_TAG_REGEX = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

function validateInputs({ versionTag, previousTag, npmTag, releaseRef }) {
  if (!VERSION_TAG_REGEX.test(versionTag)) {
    throw new Error('version_tag must be a v-prefixed semver tag.');
  }

  if (!VERSION_TAG_REGEX.test(previousTag)) {
    throw new Error('previous_tag must be a v-prefixed semver tag.');
  }

  const policy = validateReleaseInputs({ targetRef: releaseRef, version: versionTag.slice(1), tagExists: () => false });
  if (policy.npmTag !== npmTag) throw new Error('npm_tag must match the release source and version.');
  return policy;
}

function finalizeReleaseNotes({ content, versionTag, previousTag, npmTag, releaseRef = 'main' }) {
  const policy = validateInputs({ versionTag, previousTag, npmTag, releaseRef });

  if (!content.includes(`releases/download/${versionTag}`)) {
    throw new Error(`Release notes do not link to ${versionTag} downloads.`);
  }

  if (!content.includes(`compare/${previousTag}...${versionTag}`)) {
    throw new Error(`Release notes do not compare ${previousTag}...${versionTag}.`);
  }

  // Older templates recognize only a fixed set of prereleases and also print global stable aliases.
  if (policy.isPrerelease) {
    return content
      .replace('# Stable version', '# Pre-release version - use specific version tag')
      .replaceAll('@1mcp/agent@latest', '@1mcp/agent@next')
      .replace(/^docker pull ghcr\.io\/1mcp-app\/agent:(?:latest|lite)\r?$(?:\n)?/gm, '');
  }

  if (releaseRef !== 'main') {
    return content
      .replaceAll('@1mcp/agent@latest', `@1mcp/agent@${npmTag}`)
      .replaceAll('ghcr.io/1mcp-app/agent:latest', `ghcr.io/1mcp-app/agent:${policy.dockerRawTag}`)
      .replaceAll('ghcr.io/1mcp-app/agent:lite', `ghcr.io/1mcp-app/agent:${policy.dockerRawTag}-lite`);
  }

  return content
    .replace(/Use `@next` tag for NPM/g, `Use \`@${npmTag}\` tag for NPM`)
    .replace(/@1mcp\/agent@next/g, `@1mcp/agent@${npmTag}`);
}

if (require.main === module) {
  const [inputPath, outputPath, versionTag, previousTag, npmTag] = process.argv.slice(2);

  if (!inputPath || !outputPath || !versionTag || !previousTag || !npmTag) {
    console.error(
      'Usage: node scripts/finalize-release-notes.cjs <input_path> <output_path> <version_tag> <previous_tag> <npm_tag>',
    );
    process.exit(1);
  }

  try {
    const content = fs.readFileSync(inputPath, 'utf8');
    const finalized = finalizeReleaseNotes({
      content,
      versionTag,
      previousTag,
      npmTag,
      releaseRef: process.env.RELEASE_REF,
    });
    fs.writeFileSync(outputPath, finalized, 'utf8');
    console.log(`Finalized release notes for ${versionTag}.`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}

module.exports = { finalizeReleaseNotes };
