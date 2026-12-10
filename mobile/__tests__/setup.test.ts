// Reading the setup block from `npm run phone-setup`, and the address helpers.
import { cleanUrl, serverUrls } from '../src/lib/settings';
import { parseSetupBlock, setupProblem } from '../src/lib/setupBlock';

describe('parseSetupBlock', () => {
  test('the block printed by npm run phone-setup', () => {
    const block = 'LifeLog setup\nserver=https://dell.tailnet.ts.net\nhome=http://192.168.20.10:8787\ntoken=abc123\n';
    expect(parseSetupBlock(block)).toEqual({
      serverUrl: 'https://dell.tailnet.ts.net',
      lanUrl: 'http://192.168.20.10:8787',
      apiToken: 'abc123',
    });
  });

  test('pasted inside an email with other text, Windows line endings and "key: value"', () => {
    const text = 'Hi,\r\nhere it is:\r\n\r\n  Server: https://a.ts.net \r\n  Token: "xyz"\r\nThanks!\r\n';
    expect(parseSetupBlock(text)).toEqual({ serverUrl: 'https://a.ts.net', apiToken: 'xyz' });
  });

  test('a JSON object, with the app\'s own names', () => {
    const json = 'copy this: {"serverUrl":"https://a.ts.net","lanUrl":"http://10.0.0.2:8787","apiToken":"t","deviceName":"ipad"}';
    expect(parseSetupBlock(json)).toEqual({ serverUrl: 'https://a.ts.net', lanUrl: 'http://10.0.0.2:8787', apiToken: 't', deviceName: 'ipad' });
  });

  test('API_TOKEN copied straight from the server .env', () => {
    expect(parseSetupBlock('API_TOKEN=deadbeef\nPORT=8787').apiToken).toBe('deadbeef');
  });

  test('broken JSON falls back to reading lines', () => {
    expect(parseSetupBlock('{ oops\ntoken=t\nhome=http://h:1 }')).toMatchObject({ apiToken: 't' });
  });

  test('ignores keys it does not know and empty values', () => {
    expect(parseSetupBlock('colour=blue\ntoken=\nserver=   ')).toEqual({});
  });
});

describe('setupProblem', () => {
  test('a usable block', () => {
    expect(setupProblem({ apiToken: 't', serverUrl: 'https://a.ts.net' })).toBeNull();
    expect(setupProblem({ apiToken: 't', lanUrl: 'http://192.168.1.2:8787' })).toBeNull();
  });

  test('says what is missing or wrong', () => {
    expect(setupProblem({ serverUrl: 'https://a' })).toMatch(/No token/);
    expect(setupProblem({ apiToken: 't' })).toMatch(/No server address/);
    expect(setupProblem({ apiToken: 't', serverUrl: 'dell.ts.net' })).toMatch(/doesn't look like an address/);
    expect(setupProblem({ apiToken: 't', lanUrl: 'javascript:alert(1)' })).toMatch(/doesn't look like an address/);
  });
});

describe('server addresses', () => {
  test('cleanUrl trims spaces and trailing slashes', () => {
    expect(cleanUrl('  https://a.ts.net///  ')).toBe('https://a.ts.net');
  });

  test('serverUrls drops blanks and duplicates, Tailscale first', () => {
    expect(serverUrls({ serverUrl: 'https://a/', lanUrl: 'http://b' })).toEqual(['https://a', 'http://b']);
    expect(serverUrls({ serverUrl: 'http://b/', lanUrl: 'http://b' })).toEqual(['http://b']);
    expect(serverUrls({ serverUrl: ' ', lanUrl: '' })).toEqual([]);
  });
});
