import { expect, test } from '@playwright/test';

async function login(page, name) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(name+'@factorypulse.demo');
  await page.getByLabel('Password').fill('FactoryPulseDemo!2026');
  await page.getByRole('button',{name:'Sign in',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Overview',exact:true})).toBeVisible();
}

const capture = async (page,info,name) => {
  const path=info.outputPath(name+'.png');
  await page.screenshot({path,fullPage:true,animations:'disabled'});
  await info.attach(name,{path,contentType:'image/png'});
};

test('manager, operator and technician complete the simulated overheating workflow', async ({ browser, baseURL }, info) => {
  const make=async()=>await browser.newContext({baseURL,viewport:{width:1440,height:900}});
  const contexts=await Promise.all([make(),make(),make()]);
  try {
    const [manager,operator,tech]=await Promise.all(contexts.map(context=>context.newPage()));
    await Promise.all([login(manager,'manager'),login(operator,'operator'),login(tech,'tech')]);
    await expect(manager.getByRole('status').filter({hasText:'Live updates'})).toBeVisible();
    await expect(manager.getByRole('heading',{name:'Production lines'})).toBeVisible();
    await capture(manager,info,'overview');
    await manager.getByRole('link',{name:'Equipment',exact:true}).click();
    await manager.getByLabel('Search devices').fill('north-l1-m01');
    await expect(manager.getByRole('table').getByRole('row')).toHaveCount(2);
    await manager.getByRole('link',{name:/Assembly motor 1/}).click();
    await expect(manager.getByRole('heading',{name:'Temperature · °C'})).toBeVisible();
    await capture(manager,info,'device');
    await manager.getByRole('link',{name:'Simulator',exact:true}).click();
    await expect(manager.getByRole('button',{name:'Start scenario'})).toBeVisible();
    const devicePicker=manager.getByLabel('Device',{exact:true});
    await devicePicker.selectOption({label:'north-l1-m01 · Assembly motor 1'});
    await manager.getByLabel('Duration in seconds').fill('65');
    await manager.getByRole('button',{name:'Start scenario'}).click();
    await expect(manager.getByRole('row').filter({hasText:'Overheat'}).getByRole('button',{name:'Stop scenario'})).toBeVisible();

    await operator.getByRole('link',{name:'Alerts',exact:true}).click();
    const alert=operator.getByRole('row').filter({hasText:'temperature_c'}).filter({hasText:'Critical'});
    await expect(alert).toHaveCount(1);
    await alert.getByRole('button',{name:'Acknowledge',exact:true}).click();
    await expect(alert.getByText('Acknowledged',{exact:true})).toBeVisible();
    await alert.getByRole('link',{name:'View incident'}).click();
    await operator.getByRole('button',{name:'Acknowledge incident'}).click();
    await expect(operator.getByRole('heading',{name:/INC-.*High temperature/})).toBeVisible();
    await expect(operator.getByRole('button',{name:'Acknowledge incident'})).toHaveCount(0);
    const incidentUrl=operator.url();

    await manager.goto(incidentUrl);
    await expect(manager.getByText(/block resolution/)).toBeVisible();
    await manager.getByText('Create corrective order',{exact:true}).click();
    await manager.getByLabel('Title').fill('Inspect the simulated cooling system');
    await manager.getByLabel('Technician').selectOption({label:'Taylor Chen'});
    await manager.getByRole('button',{name:'Create work order',exact:true}).click();
    await expect(manager.getByText('Inspect the simulated cooling system',{exact:true})).toBeVisible();
    await capture(manager,info,'incident');

    await tech.getByRole('link',{name:'Work orders',exact:true}).click();
    await tech.getByLabel('My assignments').check();
    const order=tech.getByRole('row').filter({hasText:'Inspect the simulated cooling system'});
    await expect(order).toBeVisible();
    await order.getByRole('link').click();
    await tech.locator('summary').filter({hasText:/^Start$/}).click();
    await tech.getByRole('button',{name:'Start',exact:true}).click();
    await expect(tech.getByRole('heading',{name:/WO-.*Inspect the simulated cooling system/})).toBeVisible();
    await tech.locator('summary').filter({hasText:/^Complete$/}).click();
    await tech.getByLabel('Notes',{exact:true}).fill('Inspected and corrected the simulated cooling fault.');
    await tech.getByRole('button',{name:'Complete',exact:true}).click();
    await expect(tech.locator('.badge').filter({hasText:/^Completed$/})).toBeVisible();
    await capture(tech,info,'work-order');

    await manager.getByRole('link',{name:'Simulator',exact:true}).click();
    const active=manager.getByRole('row').filter({hasText:'Overheat'}).getByRole('button',{name:'Stop scenario'});
    if(await active.isVisible())await active.click();
    await manager.goto(incidentUrl);
    await expect(manager.getByRole('button',{name:'Resolve incident'})).toBeVisible({timeout:25000});
    await manager.getByLabel('Resolution note').fill('Telemetry recovered and simulated repair verified.');
    await manager.getByRole('button',{name:'Resolve incident'}).click();
    await expect(manager.getByText('Resolved',{exact:true})).toBeVisible();
  } finally { await Promise.all(contexts.map(context=>context.close())); }
});

test('viewer can navigate the real dashboard on mobile with keyboard and read-only controls', async ({ page }, info) => {
  await page.setViewportSize({width:375,height:812});
  await login(page,'viewer');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link',{name:'Skip to content'})).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button',{name:'Toggle navigation'})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link',{name:'Simulator',exact:true})).toHaveCount(0);
  await page.getByRole('link',{name:'Equipment',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Equipment',exact:true})).toBeVisible();
  const viewport=await page.evaluate(()=>({width:window.innerWidth,scroll:document.documentElement.scrollWidth}));
  expect(viewport.scroll).toBeLessThanOrEqual(viewport.width);
  await capture(page,info,'mobile');
  await page.setViewportSize({width:768,height:1024});
  await expect(page.getByLabel('Search devices')).toBeVisible();
});
