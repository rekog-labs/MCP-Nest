import { describe, expect, it } from 'bun:test';
import {
  REFUSED_REDIRECT_URI_SCHEMES,
  hasRefusedRedirectUriScheme,
  isUsableRedirectUri,
  matchesRegisteredRedirectUri,
  redirectUriScheme,
} from './redirect-uri';

describe('matchesRegisteredRedirectUri', () => {
  it('accepts an exact match', () => {
    expect(
      matchesRegisteredRedirectUri(
        ['https://app.example.com/cb'],
        'https://app.example.com/cb',
      ),
    ).toBe(true);
  });

  it('rejects empty input', () => {
    expect(matchesRegisteredRedirectUri([], 'http://localhost/cb')).toBe(false);
    expect(matchesRegisteredRedirectUri(undefined, 'http://localhost/cb')).toBe(
      false,
    );
    expect(matchesRegisteredRedirectUri(['http://localhost/cb'], '')).toBe(
      false,
    );
    expect(
      matchesRegisteredRedirectUri(['http://localhost/cb'], undefined),
    ).toBe(false);
  });

  describe('loopback port variance (RFC 8252 §7.3)', () => {
    it.each([
      ['http://localhost/callback', 'http://localhost:3118/callback'],
      ['http://localhost:9000/callback', 'http://localhost:3118/callback'],
      ['http://127.0.0.1/callback', 'http://127.0.0.1:41234/callback'],
      ['http://[::1]/callback', 'http://[::1]:41234/callback'],
      ['http://localhost:3118/callback', 'http://localhost/callback'],
    ])('registered %s accepts %s', (registered, candidate) => {
      expect(matchesRegisteredRedirectUri([registered], candidate)).toBe(true);
    });

    it('accepts what Claude Code actually sends against its published document', () => {
      const claudeCode = [
        'http://localhost/callback',
        'http://127.0.0.1/callback',
      ];
      expect(
        matchesRegisteredRedirectUri(claudeCode, 'http://localhost:3118/callback'),
      ).toBe(true);
      expect(
        matchesRegisteredRedirectUri(claudeCode, 'http://127.0.0.1:3118/callback'),
      ).toBe(true);
    });

    it('does not let localhost stand in for 127.0.0.1 or vice versa', () => {
      expect(
        matchesRegisteredRedirectUri(
          ['http://localhost/callback'],
          'http://127.0.0.1:3118/callback',
        ),
      ).toBe(false);
      expect(
        matchesRegisteredRedirectUri(
          ['http://127.0.0.1/callback'],
          'http://localhost:3118/callback',
        ),
      ).toBe(false);
    });

    it('still requires scheme, path and query to match', () => {
      const registered = ['http://localhost/callback?x=1'];
      expect(
        matchesRegisteredRedirectUri(registered, 'https://localhost:3118/callback?x=1'),
      ).toBe(false);
      expect(
        matchesRegisteredRedirectUri(registered, 'http://localhost:3118/callback/'),
      ).toBe(false);
      expect(
        matchesRegisteredRedirectUri(registered, 'http://localhost:3118/other?x=1'),
      ).toBe(false);
      expect(
        matchesRegisteredRedirectUri(registered, 'http://localhost:3118/callback?x=2'),
      ).toBe(false);
      expect(
        matchesRegisteredRedirectUri(registered, 'http://localhost:3118/callback?x=1'),
      ).toBe(true);
    });
  });

  describe('only the port may differ', () => {
    it('rejects userinfo the registered URI does not have', () => {
      expect(
        matchesRegisteredRedirectUri(
          ['http://localhost/callback'],
          'http://attacker@localhost:3118/callback',
        ),
      ).toBe(false);
    });

    it('rejects a fragment the registered URI does not have', () => {
      expect(
        matchesRegisteredRedirectUri(
          ['http://localhost/callback'],
          'http://localhost:3118/callback#x',
        ),
      ).toBe(false);
    });

    it.each([
      // `URL` would fold each of these into `http://<host>:3118/callback`.
      'http://localhost:3118/x/../callback',
      'http://LOCALHOST:3118/callback',
      'http://127.1:3118/callback',
      'http://2130706433:3118/callback',
      'http://localhost:03118/callback',
      // An explicit default port is not canonical either.
      'http://localhost:80/callback',
    ])('rejects the non-canonical spelling %s', (candidate) => {
      expect(
        matchesRegisteredRedirectUri(
          ['http://localhost/callback', 'http://127.0.0.1/callback'],
          candidate,
        ),
      ).toBe(false);
    });

    it('keeps the scheme it was registered with, https included', () => {
      expect(
        matchesRegisteredRedirectUri(
          ['https://localhost/callback'],
          'https://localhost:8443/callback',
        ),
      ).toBe(true);
      expect(
        matchesRegisteredRedirectUri(
          ['https://localhost/callback'],
          'http://localhost:8443/callback',
        ),
      ).toBe(false);
    });

    it('gives 0.0.0.0 no leniency: it is every interface, not loopback', () => {
      expect(
        matchesRegisteredRedirectUri(
          ['http://0.0.0.0/callback'],
          'http://0.0.0.0:3118/callback',
        ),
      ).toBe(false);
    });

    it('does not treat other 127/8 addresses as 127.0.0.1', () => {
      expect(
        matchesRegisteredRedirectUri(
          ['http://127.0.0.1/callback'],
          'http://127.0.0.2:3118/callback',
        ),
      ).toBe(false);
    });
  });

  describe('non-loopback hosts stay exact', () => {
    it('rejects a port change on a public host', () => {
      expect(
        matchesRegisteredRedirectUri(
          ['https://app.example.com/cb'],
          'https://app.example.com:8443/cb',
        ),
      ).toBe(false);
    });

    it('rejects a loopback-looking subdomain', () => {
      expect(
        matchesRegisteredRedirectUri(
          ['http://localhost/cb'],
          'http://localhost.evil.example:80/cb',
        ),
      ).toBe(false);
      expect(
        matchesRegisteredRedirectUri(
          ['http://localhost.evil.example/cb'],
          'http://localhost.evil.example:8080/cb',
        ),
      ).toBe(false);
    });

    it('rejects a candidate whose registered entry is not loopback', () => {
      expect(
        matchesRegisteredRedirectUri(
          ['http://app.example.com/cb'],
          'http://localhost:3118/cb',
        ),
      ).toBe(false);
    });

    it('rejects unparseable URIs without throwing', () => {
      expect(matchesRegisteredRedirectUri(['not a url'], 'http://localhost:1/cb')).toBe(
        false,
      );
      expect(matchesRegisteredRedirectUri(['http://localhost/cb'], 'not a url')).toBe(
        false,
      );
    });
  });
});

/**
 * Each of these is, to a browser, one of the refused schemes. The second
 * column is what `redirectUriScheme` must read out of it.
 */
const REFUSED: [string, string][] = [
  ['javascript:alert(document.domain)//', 'javascript:'],
  ['data:text/html,<script>alert(1)</script>', 'data:'],
  ['vbscript:msgbox(1)', 'vbscript:'],
  ['blob:https://app.example.com/0b1c', 'blob:'],
  ['file:///etc/passwd', 'file:'],
  ['about:blank', 'about:'],
  // Case: the WHATWG parser lowercases the scheme.
  ['JaVaScRiPt:alert(1)', 'javascript:'],
  ['DATA:text/html,x', 'data:'],
  ['ABOUT:blank', 'about:'],
  // Leading and trailing C0 controls and spaces: the parser strips them.
  [' javascript:alert(1)', 'javascript:'],
  ['\u0000javascript:alert(1)', 'javascript:'],
  ['\u0001\u001fjavascript:alert(1)', 'javascript:'],
  ['\tjavascript:alert(1)\n', 'javascript:'],
  // Tabs and newlines anywhere: the parser removes them.
  ['java\tscript:alert(1)', 'javascript:'],
  ['java\nscript:alert(1)', 'javascript:'],
  ['java\rscript:alert(1)', 'javascript:'],
  ['javascript\t:alert(1)', 'javascript:'],
  // The parser throws on these; the fallback reads the scheme anyway.
  ['java\u0000script:alert(1)', 'javascript:'],
  ['java script:alert(1)', 'javascript:'],
  ['﻿javascript:alert(1)', 'javascript:'],
  [' javascript:alert(1)', 'javascript:'],
  ['file://[bad/x', 'file:'],
];

/** Legitimate redirect URIs, of every kind MCP clients use. */
const USABLE = [
  'http://localhost:8080/callback',
  'http://localhost/callback',
  'http://127.0.0.1:3118/callback',
  'http://[::1]:41234/callback',
  'https://app.example.com/cb',
  'cursor://anysphere.cursor-retrieval/oauth/user-mcp/callback',
  'vscode://vscode.github-authentication/did-authenticate',
  'com.example.app:/callback',
  'urn:ietf:wg:oauth:2.0:oob',
  // The parser strips the space, and the code is sent with `new URL()`.
  ' https://app.example.com/cb',
];

/** Not an absolute URL: `new URL()` throws, so no redirect to them can work. */
const NOT_ABSOLUTE = [
  'not a url',
  '/relative',
  '//app.example.com/cb',
  '',
  'http://localhost:*/callback',
  // Neither of these is a scheme, to the parser nor to a browser.
  '%6Aavascript:alert(1)',
  'javascript&colon;alert(1)',
];

describe('redirectUriScheme', () => {
  it.each(REFUSED)('reads %j as %s', (uri, scheme) => {
    expect(redirectUriScheme(uri)).toBe(scheme);
  });

  it('reads the scheme of a native client', () => {
    expect(redirectUriScheme('com.example.app:/callback')).toBe(
      'com.example.app:',
    );
    expect(redirectUriScheme('cursor://x/cb')).toBe('cursor:');
  });

  it('finds no scheme where there is none', () => {
    expect(redirectUriScheme('/relative')).toBeNull();
    expect(redirectUriScheme('not a url')).toBeNull();
    expect(redirectUriScheme('%6Aavascript:alert(1)')).toBeNull();
    expect(redirectUriScheme('')).toBeNull();
  });
});

describe('hasRefusedRedirectUriScheme', () => {
  it.each(REFUSED.map(([uri]) => uri))('refuses %j', (uri) => {
    expect(hasRefusedRedirectUriScheme(uri)).toBe(true);
  });

  it.each(USABLE)('accepts %j', (uri) => {
    expect(hasRefusedRedirectUriScheme(uri)).toBe(false);
  });

  it.each(NOT_ABSOLUTE)('leaves %j to the parseability check', (uri) => {
    expect(hasRefusedRedirectUriScheme(uri)).toBe(false);
  });

  it('refuses exactly the documented schemes', () => {
    expect([...REFUSED_REDIRECT_URI_SCHEMES].sort()).toEqual(
      ['about:', 'blob:', 'data:', 'file:', 'javascript:', 'vbscript:'].sort(),
    );
  });
});

describe('isUsableRedirectUri', () => {
  it.each(USABLE)('accepts %j', (uri) => {
    expect(isUsableRedirectUri(uri)).toBe(true);
  });

  it.each(REFUSED.map(([uri]) => uri))('refuses %j', (uri) => {
    expect(isUsableRedirectUri(uri)).toBe(false);
  });

  it.each(NOT_ABSOLUTE)('refuses %j, which is not an absolute URL', (uri) => {
    expect(isUsableRedirectUri(uri)).toBe(false);
  });

  it('refuses what is not a string', () => {
    expect(isUsableRedirectUri(undefined)).toBe(false);
    expect(isUsableRedirectUri(['https://app.example.com/cb'])).toBe(false);
    expect(isUsableRedirectUri({ toString: () => 'https://x/cb' })).toBe(false);
  });
});
