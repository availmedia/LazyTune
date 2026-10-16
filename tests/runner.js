// Tiny in-browser test runner. Results render on the page and land in window.__testResults.

const suites = [];
let current = null;

export function describe(name, fn) {
  const suite = { name, tests: [] };
  suites.push(suite);
  current = suite;
  fn();
  current = null;
}

export function it(name, fn) {
  current.tests.push({ name, fn });
}

class AssertionError extends Error {}

export const expect = {
  equal(actual, expected, msg = '') {
    if (actual !== expected) throw new AssertionError(`${msg} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  },
  ok(value, msg = 'expected truthy') {
    if (!value) throw new AssertionError(msg);
  },
  near(actual, expected, tol, msg = '') {
    if (!(Math.abs(actual - expected) <= tol)) throw new AssertionError(`${msg} expected ${expected} +- ${tol}, got ${actual}`);
  },
  between(actual, lo, hi, msg = '') {
    if (!(actual >= lo && actual <= hi)) throw new AssertionError(`${msg} expected between ${lo} and ${hi}, got ${actual}`);
  },
  arrayEqual(actual, expected, msg = '') {
    if (actual.length !== expected.length) throw new AssertionError(`${msg} length ${actual.length} vs ${expected.length}`);
    for (let i = 0; i < actual.length; i++) {
      if (actual[i] !== expected[i]) throw new AssertionError(`${msg} index ${i}: expected ${expected[i]}, got ${actual[i]}`);
    }
  },
  throws(fn, msg = 'expected to throw') {
    let threw = false;
    try {
      fn();
    } catch {
      threw = true;
    }
    if (!threw) throw new AssertionError(msg);
  },
};

export async function run() {
  const out = document.getElementById('out');
  const results = { passed: 0, failed: 0, failures: [], durationMs: 0 };
  const t0 = performance.now();
  for (const suite of suites) {
    const sec = document.createElement('section');
    sec.innerHTML = `<h2>${suite.name}</h2>`;
    out.appendChild(sec);
    for (const test of suite.tests) {
      const row = document.createElement('div');
      const start = performance.now();
      try {
        await test.fn();
        results.passed++;
        row.className = 'pass';
        row.textContent = `PASS  ${test.name}  (${(performance.now() - start).toFixed(0)} ms)`;
      } catch (err) {
        results.failed++;
        results.failures.push({ suite: suite.name, test: test.name, error: String(err && err.stack ? err.stack : err) });
        row.className = 'fail';
        row.textContent = `FAIL  ${test.name}: ${err && err.message ? err.message : err}`;
      }
      sec.appendChild(row);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  results.durationMs = Math.round(performance.now() - t0);
  const summary = document.getElementById('summary');
  summary.textContent = `${results.passed} passed, ${results.failed} failed in ${results.durationMs} ms`;
  summary.className = results.failed ? 'fail' : 'pass';
  window.__testResults = results;
  return results;
}
