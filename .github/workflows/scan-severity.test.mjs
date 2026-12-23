// @Project: @cldmv/.github
// @Filename: /.github/workflows/scan-severity.test.mjs
// @Date: 2026-12-23
// @Author: Shinrai
// @Last modified: 2026-12-23
// @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

// @fileoverview trivy-action ignores `severity` for SARIF output unless
// `limit-severities-for-sarif` is on, so a low finding would fail a scan set to
// CRITICAL,HIGH. Every Trivy step that sets a severity has to set both.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
const ok = (name, cond) => {
	if (cond) {
		console.log(`  ✅ ${name}`);
	} else {
		failures++;
		console.error(`  ❌ ${name}`);
	}
};

let found = 0;
for (const file of fs.readdirSync(here).filter((name) => name.endsWith(".yml"))) {
	const steps = fs.readFileSync(path.join(here, file), "utf8").split(/^ {12}- /m);
	for (const step of steps.filter((text) => /^ +uses: aquasecurity\/trivy-action@/m.test(text))) {
		found++;
		const name = step.match(/^name: (.+)$/m)?.[1] ?? "unnamed step";
		ok(`${file}: "${name}" sets a severity`, /^ +severity: \$\{\{ inputs\.(?:scan_)?severity \}\}$/m.test(step));
		ok(`${file}: "${name}" applies it to SARIF too`, /^ +limit-severities-for-sarif: true$/m.test(step));
	}
}
ok("both scan workflows were read (1 + 4 steps)", found === 5);

if (failures > 0) {
	console.error(`❌ ${failures} check(s) failed`);
	process.exit(1);
}
console.log("scan-severity: all checks passed");
