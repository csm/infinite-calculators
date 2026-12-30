#!/usr/bin/env node
// Milestone-3 generation test (doc/plan.md §6/§12): the describe -> stream ->
// extract -> symbol-scan -> sandbox install pipeline, driven through the
// real app, real sandbox worker, and real proxy/server.mjs -- only the
// *model* is fake (proxy/providers/fake.mjs, via GENERATION_PROVIDER=fake),
// since there's no API key or network access to a real LLM in this test
// environment. Everything else (streaming SSE parsing, symbol scan, sandbox
// eval/validate/smoke-test, the repair-prompt round trip) is exercised for
// real. A failure stops and shows the bad source instead of auto-retrying
// (a real-world finding from this milestone -- see doc/plan.md); Retry
// re-queues a repair-style attempt on demand. Requires `npm run build` to
// have been run first.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const httpPort = 8126;
const proxyPort = 8790;

function waitForServer(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      fetch(url).then(() => resolve()).catch((err) => {
        if (Date.now() > deadline) reject(err);
        else setTimeout(attempt, 200);
      });
    };
    attempt();
  });
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertIncludes(actual, expected, message) {
  if (!actual.includes(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(actual)} to include ${JSON.stringify(expected)}`);
  }
}

const httpServer = spawn('npx', ['--yes', 'http-server', '.', '-p', String(httpPort), '-c-1', '--silent'], {
  cwd: root,
  stdio: 'inherit',
});
const proxyServer = spawn('node', ['proxy/server.mjs'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, GENERATION_PROVIDER: 'fake', PORT: String(proxyPort) },
});

let browser;
try {
  await Promise.all([
    waitForServer(`http://localhost:${httpPort}/src/host/index.html`, 15000),
    waitForServer(`http://localhost:${proxyPort}/`, 15000).catch(() => {}), // 404s on GET /, just needs to be listening
  ]);

  browser = await chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {},
  );
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(
    (endpoint) => {
      window.GENERATE_ENDPOINT = endpoint;
    },
    `http://localhost:${proxyPort}/api/generate`,
  );

  await page.goto(`http://localhost:${httpPort}/src/host/index.html`);
  await page.waitForFunction(
    () => document.querySelector('.calculator-card h1')?.textContent === 'Tip calculator',
    { timeout: 15000 },
  );

  // A valid fenced calculator with Unicode must install on the first attempt.
  await page.fill('.generation-panel input', 'a calculator that splits a bill with a tip');
  await page.dispatchEvent('.generation-panel input', 'input');
  await page.click('.generation-panel button');
  await page.waitForFunction(
    () => document.querySelector('.calculator-card h1')?.textContent === 'Fake tip calculator',
    { timeout: 15000 },
  );
  assertIncludes(await page.textContent('.outputs'), '$9.00', 'generated calculator computes tip on its own defaults');
  assertEqual(await page.inputValue('.generation-panel input'), '', 'description box clears after a successful generation');
  assertEqual(await page.$('.generation-error'), null, 'no error banner after a successful generation');

  // Failure + manual retry: MAKE_IT_BROKEN makes the fake provider's first
  // attempt an invalid calculator (fails the smoke test). It must stop
  // there -- no auto-retry -- and show the actual bad source alongside the
  // error, so a real failure can be inspected. Clicking Retry re-queues a
  // repair-style attempt (fake provider's repair turn returns a valid
  // calculator), which should then install successfully.
  await page.fill('.generation-panel input', 'MAKE_IT_BROKEN a tip calculator');
  await page.dispatchEvent('.generation-panel input', 'input');
  await page.click('.generation-panel button');
  await page.waitForSelector('.generation-error', { timeout: 20000 });
  assertIncludes(
    await page.textContent('.generation-bad-source-code'),
    'not a number',
    'the actual failing source is shown, not just a generic error',
  );
  assertEqual(
    await page.textContent('.calculator-card h1'),
    'Fake tip calculator',
    'the last-good calculator from the previous generation keeps running while this one is broken',
  );

  await page.click('.generation-error-actions >> text=Retry');
  await page.waitForFunction(() => !document.querySelector('.generation-error'), { timeout: 5000 });
  await page.waitForFunction(
    () => {
      const outputs = document.querySelector('.outputs')?.textContent || '';
      return document.querySelector('.calculator-card h1')?.textContent === 'Fake tip calculator'
        && outputs.includes('$9.00');
    },
    { timeout: 20000 },
  );
  assertEqual(await page.$('.generation-error'), null, 'no error banner once the manual retry succeeds');

  // Dismiss without retrying: ALWAYS_BROKEN_MARKER never recovers even on a
  // repair turn, so Dismiss (rather than Retry) should just clear the error
  // and bad-source panel, leaving the last-good calculator undisturbed.
  await page.fill('.generation-panel input', 'ALWAYS_BROKEN please');
  await page.dispatchEvent('.generation-panel input', 'input');
  await page.click('.generation-panel button');
  await page.waitForSelector('.generation-error', { timeout: 20000 });

  await page.click('.generation-error-actions >> text=Dismiss');
  await page.waitForFunction(
    () => !document.querySelector('.generation-error') && !document.querySelector('.generation-bad-source'),
    { timeout: 5000 },
  );
  assertEqual(
    await page.textContent('.calculator-card h1'),
    'Fake tip calculator',
    'the last-good calculator keeps running after dismissing a failed generation',
  );

  // The calculator must still install when the stream cuts off in either
  // the closing fence or the prose that follows it.
  for (const marker of ['TRUNCATE_AFTER_CODE', 'TRUNCATE_CLOSING_FENCE']) {
    await page.fill('.generation-panel input', `${marker} a tip calculator`);
    await page.dispatchEvent('.generation-panel input', 'input');
    await page.click('.generation-panel button');
    await page.waitForFunction(
      () => document.querySelector('.generation-panel input')?.value === ''
        && !document.querySelector('.generation-error'),
      null,
      { timeout: 20000 },
    );
    assertEqual(
      await page.textContent('.calculator-card h1'),
      'Fake tip calculator',
      `the calculator still installs after ${marker}`,
    );
    assertIncludes(await page.textContent('.outputs'), '$9.00', 'the salvaged calculator computes on its defaults');
  }

  // Truncated stream, incomplete calculator: TRUNCATE_MID_CODE cuts off
  // inside the form, so there is nothing to salvage -- but the error shown
  // (and fed to the repair prompt) must be the truncation one, not a bare
  // parse error with the real cause discarded.
  await page.fill('.generation-panel input', 'TRUNCATE_MID_CODE a tip calculator');
  await page.dispatchEvent('.generation-panel input', 'input');
  await page.click('.generation-panel button');
  await page.waitForSelector('.generation-error', { timeout: 20000 });
  assertIncludes(
    await page.textContent('.generation-error'),
    'cut off by the token limit',
    'a truncated-mid-form generation reports the token cutoff as the cause',
  );
  await page.click('.generation-error-actions >> text=Dismiss');
  await page.waitForFunction(() => !document.querySelector('.generation-error'), { timeout: 5000 });

  // A mortgage must replace the entire tip card and render its term and extra payment controls.
  const examples = JSON.parse(readFileSync(join(root, 'prompts/examples.json'), 'utf8'));
  const mortgage = examples.find(example => example.description === 'mortgage payments with extra principal payments');
  await page.route(`http://localhost:${proxyPort}/api/generate`, route => route.fulfill({
    contentType: 'text/event-stream',
    headers: { 'Access-Control-Allow-Origin': '*' },
    body: `data: ${JSON.stringify({ delta: mortgage.source })}\n\ndata: {"done":true}\n\n`,
  }));

  const card = page.locator('.calculator-card');
  await card.getByRole('button', { name: 'Show source' }).click();
  await card.locator('.source-editor').waitFor();
  const oldCard = await card.elementHandle();
  await page.locator('.generation-panel input').fill('mortgage calculator with extra principal');
  await page.locator('.generation-panel button').click();
  await card.getByRole('heading', { name: 'Mortgage payment' }).waitFor();
  assertEqual(await oldCard.evaluate(element => element.isConnected), false, 'the old card was replaced');
  assertEqual(await card.locator('.source-editor').inputValue(), mortgage.source, 'the open source editor shows the installed calculator');
  assertEqual(
    (await card.locator('.output-label').allTextContents()).join(', '),
    'Monthly payment, Total interest paid, Months to payoff',
    'all output rows belong to the mortgage',
  );
  const term = card.locator('select');
  const monthly = card.locator('.output-row').filter({ hasText: 'Monthly payment' });
  assertEqual(await term.inputValue(), '30', 'the term displays the calculator default');
  await monthly.getByText('$1896.20', { exact: true }).waitFor();

  await term.selectOption('15');
  await monthly.getByText('$2613.32', { exact: true }).waitFor();
  assertEqual(await term.inputValue(), '15', 'the chosen term survives recompute');

  const payoff = card.locator('.output-row').filter({ hasText: 'Months to payoff' }).locator('.output-value');
  const originalMonths = Number(await payoff.innerText());
  await card.getByLabel('Extra monthly payment', { exact: false }).fill('200');
  await page.waitForFunction(
    ({ label, previous }) => [...document.querySelectorAll('.output-row')].some(row => {
      return row.querySelector('.output-label')?.textContent === label
        && Number(row.querySelector('.output-value')?.textContent) < previous;
    }),
    { label: 'Months to payoff', previous: originalMonths },
    { timeout: 5000 },
  );

  assertEqual(pageErrors.length, 0, 'no uncaught page errors');
  console.log('PASS: generation handles retry and truncation, and replaces the tip card with a working mortgage calculator');
} finally {
  if (browser) await browser.close();
  httpServer.kill();
  proxyServer.kill();
}
