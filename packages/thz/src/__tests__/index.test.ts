import { runProviderTestSuite } from '@computesdk/test-utils';
import { thz } from '../index';

runProviderTestSuite({
  name: 'thz',
  provider: thz({}),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: { streaming: 'shell', processes: 'shell' },
  skipIntegration: !process.env.THZ_API_KEY,
});
