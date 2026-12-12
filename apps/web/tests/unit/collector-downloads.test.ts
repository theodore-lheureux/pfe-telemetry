import { expect, test } from "bun:test";
import { collectorDownloads } from "../../src/collectors/collector-downloads";

const tag = "release-9bb61c77774cdd7407d731d2981d2476b8bd7ad3-46916599669-1";
const repository = "https://github.com/theodore-lheureux/pfe-telemetry";

test("uses the app build's release for both Linux downloads, checksums and instructions", () => {
	const downloads = collectorDownloads(tag);
	expect(downloads.setup).toBe(
		`${repository}/blob/${tag}/docs/collector-setup.md`,
	);
	expect(downloads.assets).toHaveLength(2);
	for (const [index, architecture] of (["amd64", "arm64"] as const).entries()) {
		const archive = `${repository}/releases/download/${tag}/recount-collector-${architecture}.tar.gz`;
		expect(downloads.assets[index]).toEqual({
			arch: architecture,
			archive,
			checksum: `${archive}.sha256`,
		});
	}
});

test("unversioned builds show the release index instead of guessing a download", () => {
	for (const tag of [undefined, "latest", "../../other-repo"]) {
		expect(collectorDownloads(tag)).toEqual({
			releases: `${repository}/releases`,
			setup: `${repository}/blob/main/docs/collector-setup.md`,
			assets: [],
		});
	}
});
