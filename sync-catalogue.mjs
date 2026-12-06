import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const ROOT = 'https://raw.githubusercontent.com/arturayupov/womens-fashion-catalog-open-data/main/data';
const MAX_AGE_DAYS = Number(process.env.MAX_CATALOG_AGE_DAYS || 10);
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || 'dailyspace-51906';

async function fetchJson(name) {
  const response = await fetch(`${ROOT}/${name}`, { headers: { 'user-agent': 'DailySpace-Fashion-Sync/1.0' } });
  if (!response.ok) throw new Error(`Could not fetch ${name}: HTTP ${response.status}`);
  return response.json();
}
function required(value, label) {
  if (!value || typeof value !== 'object') throw new Error(`Invalid catalogue payload: ${label}`);
}
function cleanProduct(p) {
  required(p, 'product');
  if (!p.id || !p.title || !p.url || !p.featured_image_url) return null;
  const price = p.price || {};
  const variants = Array.isArray(p.variants) ? p.variants : [];
  return {
    id: String(p.id), handle: String(p.handle || p.id), title: String(p.title),
    url: String(p.url), productType: String(p.product_type || ''), vendor: String(p.vendor || ''),
    tags: Array.isArray(p.tags) ? p.tags.map(String).slice(0, 80) : [],
    description: String(p.description || '').slice(0, 5000),
    category: p.category ? { id: String(p.category.id || ''), name: String(p.category.name || ''), fullPath: String(p.category.full_path || '') } : null,
    price: { minUsd: Number(price.min_usd || 0), maxUsd: Number(price.max_usd || price.min_usd || 0), currency: 'USD' },
    featuredImageUrl: String(p.featured_image_url),
    images: (Array.isArray(p.images) ? p.images : []).slice(0, 12).map(i => ({ url: String(i.url || ''), alt: String(i.alt || '') })).filter(i => i.url),
    variants: variants.slice(0, 100).map(v => ({ sku: String(v.sku || ''), title: String(v.title || ''), priceUsd: Number(v.price_usd || 0), inStock: Boolean(v.in_stock), options: v.options && typeof v.options === 'object' ? v.options : {} })),
    attributes: p.metafields && typeof p.metafields === 'object' ? Object.fromEntries(Object.entries(p.metafields).map(([k,v]) => [k, String(v ?? '').slice(0, 500)])) : {},
    reviews: { rating: Number(p.reviews?.rating || 0), count: Number(p.reviews?.count || 0) },
    sourceUpdatedAt: String(p.updated_at || ''), active: true
  };
}

async function main() {
  const [stats, rawProducts, rawCollections] = await Promise.all([
    fetchJson('stats.json'), fetchJson('products.json'), fetchJson('collections.json')
  ]);
  required(stats, 'stats');
  if (!Array.isArray(rawProducts) || !Array.isArray(rawCollections)) throw new Error('Unexpected products/collections format');
  const sourceDate = Date.parse(stats.last_synced || '');
  if (!Number.isFinite(sourceDate)) throw new Error('Source stats have no valid last_synced timestamp');
  const ageDays = (Date.now() - sourceDate) / 86400000;
  if (ageDays > MAX_AGE_DAYS) throw new Error(`Source catalogue is ${ageDays.toFixed(1)} days old (limit ${MAX_AGE_DAYS}); keeping last successful catalogue.`);
  if (rawProducts.length < 100) throw new Error(`Unexpectedly small catalogue (${rawProducts.length} products); refusing to publish.`);

  const products = rawProducts.map(cleanProduct).filter(Boolean);
  if (products.length < rawProducts.length * 0.95) throw new Error('More than 5% of products failed validation; refusing to publish.');

  initializeApp({ credential: applicationDefault(), projectId: PROJECT_ID });
  const db = getFirestore();
  const metaRef = db.doc('fashionCatalogMeta/current');
  const previousMeta = await metaRef.get();
  const batchSize = 400;
  for (let i = 0; i < products.length; i += batchSize) {
    const batch = db.batch();
    for (const product of products.slice(i, i + batchSize)) {
      batch.set(db.doc(`fashionCatalogProducts/${product.id}`), product);
    }
    await batch.commit();
  }

  for (let i = 0; i < rawCollections.length; i += batchSize) {
    const batch = db.batch();
    for (const c of rawCollections.slice(i, i + batchSize)) {
      const id = String(c.id || c.handle || `collection-${i}`);
      batch.set(db.doc(`fashionCatalogCollections/${id}`), {
        id, title: String(c.title || c.name || ''), handle: String(c.handle || ''),
        url: String(c.url || ''), imageUrl: String(c.image?.url || c.image_url || ''),
        productCount: Number(c.products_count || c.product_count || 0), active: true
      });
    }
    await batch.commit();
  }

  await metaRef.set({
    source: 'Livostyle public open-data catalogue', sourceLastSynced: stats.last_synced,
    sourceProductCount: rawProducts.length, importedProductCount: products.length,
    importedCollectionCount: rawCollections.length, lastAttemptAt: FieldValue.serverTimestamp(),
    lastSuccessfulSyncAt: FieldValue.serverTimestamp(), status: 'success',
    previousSuccessfulSyncAt: previousMeta.exists ? (previousMeta.data().lastSuccessfulSyncAt || null) : null
  }, { merge: true });
  console.log(`Published ${products.length} products and ${rawCollections.length} collections from source snapshot ${stats.last_synced}.`);
}

main().catch(async error => {
  console.error(error?.stack || error);
  try {
    if (getFirestore) {
      const db = getFirestore();
      await db.doc('fashionCatalogMeta/current').set({ status: 'failed', lastAttemptAt: FieldValue.serverTimestamp(), lastError: String(error.message || error).slice(0, 1000) }, { merge: true });
    }
  } catch { /* preserve the original failure */ }
  process.exitCode = 1;
});
