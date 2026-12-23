import { Liquid } from 'liquidjs';

export const THEME_CODE_STARTER = {
  'layout/theme.liquid': '<div class="store-shell">\n  <style>{{ theme_css }}</style>\n  {{ content_for_layout }}\n</div>',
  'templates/index.liquid': '<header class="store-header"><a href="/shop/{{ shop.slug | escape }}">{{ shop.name | escape }}</a></header>\n<main class="store-home">\n  <h1>{{ theme.headline | escape }}</h1>\n  <p>{{ theme.description | escape }}</p>\n  <section><h2>Products</h2>\n    <ul class="product-grid">\n      {% for product in products %}\n      <li><a href="/shop/{{ shop.slug | escape }}/products/{{ product.handle | escape }}"><strong>{{ product.title | escape }}</strong><span>{{ product.price | escape }}</span></a></li>\n      {% else %}<li>No products available yet.</li>{% endfor %}\n    </ul>\n  </section>\n</main>',
  'assets/theme.css': '.store-shell { color: #242424; font-family: Arial, sans-serif; }\n.store-header, .store-home { margin: 0 auto; max-width: 1100px; padding: 24px; }\n.store-header { border-bottom: 1px solid #e5e7eb; font-weight: 700; }\n.store-home > h1 { font-size: 2.5rem; }\n.product-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px; list-style: none; padding: 0; }\n.product-grid a { display: grid; gap: 8px; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px; color: inherit; text-decoration: none; }',
} as const;

export async function renderLiquidStorefront(
  files: Record<string, string>,
  context: Record<string, unknown>,
): Promise<string> {
  const templates = {
    'layout/theme.liquid': files['layout/theme.liquid'] ?? THEME_CODE_STARTER['layout/theme.liquid'],
    'templates/index.liquid': files['templates/index.liquid'] ?? THEME_CODE_STARTER['templates/index.liquid'],
  };
  // Restrict render/include lookups to this in-memory map so merchant templates
  // cannot read arbitrary files from the API server's filesystem.
  const liquid = new Liquid({
    templates,
    strictFilters: false,
    strictVariables: false,
    ownPropertyOnly: true,
    parseLimit: 100_000,
    renderLimit: 1_000,
    memoryLimit: 2_000_000,
  });
  const index = await liquid.parseAndRender(templates['templates/index.liquid'], context);
  return liquid.parseAndRender(templates['layout/theme.liquid'], {
    ...context,
    content_for_layout: index,
    theme_css: files['assets/theme.css'] ?? THEME_CODE_STARTER['assets/theme.css'],
  });
}

export function validateThemeTemplate(path: string, content: string) {
  if (path !== 'assets/theme.css') new Liquid({ strictFilters: false }).parse(content);
}
