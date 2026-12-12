const repository = "https://github.com/theodore-lheureux/pfe-telemetry";
const releases = `${repository}/releases`;
const platforms = ["amd64", "arm64"] as const;

/** Hosted releases pin the collector and setup guide to the deployed web build. */
export function collectorDownloads(tag?: string) {
	if (!tag || !/^release-[0-9a-f]{40}-[0-9]+-[0-9]+$/.test(tag)) {
		return {
			releases,
			setup: `${repository}/blob/main/docs/collector-setup.md`,
			assets: [],
		};
	}
	return {
		releases,
		setup: `${repository}/blob/${tag}/docs/collector-setup.md`,
		assets: platforms.map((arch) => {
			const archive = `${releases}/download/${tag}/recount-collector-${arch}.tar.gz`;
			return { arch, archive, checksum: `${archive}.sha256` };
		}),
	};
}
