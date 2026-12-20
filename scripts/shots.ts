/**
 * Screenshot the app at real device sizes. `npm run shots`.
 *
 * This exists because driving a live Chrome through the extension was unreliable —
 * stale tabs, cached redirects from other localhost apps, resize calls that silently
 * no-op. Headless Playwright is deterministic and needs no permissions.
 */
import { chromium, type Page } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = process.env.BASE ?? 'http://localhost:3000';
const OUT = process.env.OUT ?? 'shots';

const DEVICES = [
  { name: 'iphone-15-pro', width: 393, height: 852, scale: 3 },
  { name: 'iphone-se', width: 375, height: 667, scale: 2 },
  { name: 'ipad', width: 834, height: 1112, scale: 2 },
  { name: 'desktop', width: 1440, height: 900, scale: 2 },
];

type Step = { name: string; run: (page: Page) => Promise<void> };

const STEPS: Step[] = [
  { name: '1-empty', run: async () => {} },
  {
    name: '2-clarify',
    run: async (page) => {
      await page.getByRole('textbox').first().fill('need a phone charger asap');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(1400);
    },
  },
  {
    name: '3-results',
    run: async (page) => {
      await page.getByRole('textbox').first().fill('bag of ice, charcoal and paper plates');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(2200);
    },
  },
  {
    name: '4-map',
    run: async (page) => {
      await page.getByRole('textbox').first().fill('bag of ice, charcoal and paper plates');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(2200);
      // The row is one tap target — the store name is its accessible name.
      await page.locator('li h3 button').first().click({ timeout: 10000 });
      await page.waitForTimeout(1000);
      await page.getByRole('button', { name: /directions inside/i }).click({ timeout: 10000 });
      await page.waitForTimeout(2500);
      await page.waitForTimeout(2200);
    },
  },
];

const only = process.argv.slice(2);

async function main() {
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const problems: string[] = [];

  for (const device of DEVICES) {
    if (only.length && !only.includes(device.name)) continue;
    const context = await browser.newContext({
      viewport: { width: device.width, height: device.height },
      deviceScaleFactor: device.scale,
      isMobile: device.width < 700,
      hasTouch: device.width < 700,
      geolocation: { latitude: 47.6101, longitude: -122.3344 },
      permissions: ['geolocation'],
      locale: 'en-US',
      timezoneId: 'America/Los_Angeles',
    });

    for (const step of STEPS) {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 160)));
      page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 160)}`));

      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page.waitForTimeout(600);
      try {
        await step.run(page);
      } catch (error) {
        problems.push(`${device.name}/${step.name}: ${(error as Error).message.split('\n')[0]}`);
      }

      const file = `${OUT}/${device.name}--${step.name}.png`;
      await page.screenshot({ path: file, fullPage: false });

      // Horizontal overflow is invisible in a screenshot but obvious to a user.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      if (overflow > 1) problems.push(`${device.name}/${step.name}: ${overflow}px horizontal overflow`);
      for (const e of errors) problems.push(`${device.name}/${step.name}: ${e}`);

      console.log(`  ${file}${overflow > 1 ? `  OVERFLOW ${overflow}px` : ''}`);
      await page.close();
    }
    await context.close();
  }

  await browser.close();
  if (problems.length) {
    console.log('\nProblems:');
    for (const p of problems) console.log('  -', p);
    process.exitCode = 1;
  } else {
    console.log('\nNo overflow, no console errors.');
  }
}

main();
