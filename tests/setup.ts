// Sign-in pauses are process-wide per Infisical site by design; tests that
// reuse a fixture URL must not inherit another test's refusals.
import { beforeEach } from "vitest";
import { configure } from "@testing-library/react";
import { clearSignInPauses } from "../src/engine";
beforeEach(() => clearSignInPauses());
// findBy*/waitFor default to 1 s, which a loaded machine can exceed.
configure({ asyncUtilTimeout: 15_000 });
