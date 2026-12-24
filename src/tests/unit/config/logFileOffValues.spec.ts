/**
 * INDEX_SERVER_LOG_FILE=0 used to create a log file named `0` under the state
 * root; only an empty value turned file logging off. The usual off values now
 * turn it off, the on values keep the default file, anything else is a path.
 */
import { describe, it, expect, afterEach } from 'vitest';
import path from 'path';
import { parseLoggingConfig } from '../../../config/serverConfig';
import { STATE_ROOT } from '../../../config/configUtils';

const saved = process.env.INDEX_SERVER_LOG_FILE;
afterEach(() => { if (saved === undefined) delete process.env.INDEX_SERVER_LOG_FILE; else process.env.INDEX_SERVER_LOG_FILE = saved; });
const fileFor = (v: string) => { process.env.INDEX_SERVER_LOG_FILE = v; return parseLoggingConfig('info').file; };

describe('INDEX_SERVER_LOG_FILE values', () => {
  it.each(['0', 'false', 'no', 'off', 'OFF', ' False '])('%j turns file logging off', v => {
    expect(fileFor(v)).toBeUndefined();
  });
  it.each(['1', 'true', 'yes', 'on'])('%j uses the default log file', v => {
    expect(fileFor(v)).toBe(path.join(STATE_ROOT, 'logs', 'mcp-server.log'));
  });
  it('a path is used as the log file', () => {
    expect(fileFor(path.join('custom', 'x.log'))).toBe(path.join(STATE_ROOT, 'custom', 'x.log'));
  });
});
