// More threads for Node's asynchronous file calls than its own four, so that a
// healthy network drive still gets several at once under the ration that keeps
// a silent one from taking them all (see src/drive-queue.ts).
//
// main.ts imports this before anything else: libuv reads the size once, when
// the first such call is made. Seen to take effect in Electron on macOS and
// Linux; not checked on Windows, where the ration goes on counting four.
import { ration_drives } from '../../src/drives';

process.env.UV_THREADPOOL_SIZE = '16';
ration_drives();
