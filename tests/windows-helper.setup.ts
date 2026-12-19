// Transports on Windows launch through the Job Object helper, which providers prepare
// asynchronously before connecting. Tests that call createTransport directly get it here.
import { prepareWindowsHelper } from "../server/windows-job.ts";

// V8 captures its coverage output directory at process startup. Clearing the env var
// prevents mock CLI subprocesses killed via Job Object / SIGKILL from inheriting it
// and leaving empty JSON files that fail `node --test --experimental-test-coverage`.
if (process.env.NODE_V8_COVERAGE) delete process.env.NODE_V8_COVERAGE;

if (process.platform === "win32") await prepareWindowsHelper();
