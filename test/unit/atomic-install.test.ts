import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { ATOMIC_UPDATE_COMMAND, atomicChangelogCandidates } from "../../src/atomic-rpc/install.js";

const archiveBinary = join("/home/me/.local/share/atomic/versions/0.10.22", "atomic");
const npmCli = join("/usr/lib/node_modules/@bastani/atomic/dist", "cli.js");
const windowsLauncher = join("C:/Users/me/AppData/Local/atomic/bin", "atomic.cmd");

test("atomicChangelogCandidates: covers the archive, Windows launcher and npm layouts", () => {
	assert.equal(
		atomicChangelogCandidates(archiveBinary)[0],
		join("/home/me/.local/share/atomic/versions/0.10.22", "CHANGELOG.md"),
	);
	assert.ok(
		atomicChangelogCandidates(windowsLauncher).includes(
			join("C:/Users/me/AppData/Local/atomic", "current", "CHANGELOG.md"),
		),
	);
	assert.ok(atomicChangelogCandidates(npmCli).includes(join("/usr/lib/node_modules/@bastani/atomic", "CHANGELOG.md")));
});

test("ATOMIC_UPDATE_COMMAND: tells users to update Atomic with atomic update", () => {
	assert.equal(ATOMIC_UPDATE_COMMAND, "atomic update");
});
