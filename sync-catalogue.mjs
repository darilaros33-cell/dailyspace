import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

// Public Livostyle dataset is the source. No Shopify credentials are needed.
const DATA_ROOT = 'https://raw.githubusercontent.com/arturayupov/womens-fashion-catalog-open-data/main/data';
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || 'dailyspace-51906';
const BATCH_SIZE = 350;

async function fetchJson(name) {
  const response = await fetch(`${DATA_ROOT}/${name}`, {
    headers: { 'user-agent': 'DailySpace-Fashion-Discovery/1.0' }
  });
  if (!response.ok) throw new Error(`Could not fetch ${name}: HTTP ${response.status}`);
  return response.json();
}

function cleanProduct(p) {
  if (!p || p.id == null || !p.title) return null;
  const images = Array.isArray(p.images) ? p.images : [];
  const imageUrls = images.map(i => ({ url: String(i?.url || ''), alt: String(i?.alt || '') })).filter(i => i.url);
  const featuredImageUrl = String(p.featured_image_url || imageUrls[0]?.url || '');
  if (!featuredImageUrl) return null;

  // Intentionally omit all commercial fields: price, variants/prices, stock, discounts.
  return {
    id: String(p.id),
    handle: String(p.handle || p.id),
    title: String(p.title),
    url: String(p.url || ''),
    productType: String(p.product_type || ''),
    vendor: String(p.vendor || ''),
    tags: Array.isArray(p.tags) ? p.tags.map(String).slice(0, 80) : [],
    description: String(p.description || '').slice(0, 5000),
    category: p.category ? {
      id: String(p.category.id || ''),
      name: String(p.category.name || ''),
      fullPath: String(p.category.full_path || '')
    } : null,
    featuredImageUrl,
    images: imageUrls.slice(0, 12),
    attributes: p.metafields && typeof p.metafields === 'object'
      ? Object.fromEntries(Object.entries(p.metafields).map(([k, v]) => [k, String(v ?? '').slice(0, 500)]))
      : {},
    sourceUpdatedAt: String(p.updated_at || ''),
    source: 'Livostyle public open-data catalogue',
    active: true
  };
}

async function main() {
  const [stats, rawProducts, rawCollections] = await Promise.all([
    fetchJson('stats.json'), fetchJson('products.json'), fetchJson('collections.json')
  ]);
  if (!stats || !stats.last_synced) throw new Error('stats.json is missing last_synced.');
  if (!Array.isArray(rawProducts) || rawProducts.length < 100) {
    throw new Error(`Unexpected products.json payload (${Array.isArray(rawProducts) ? rawProducts.length : 'not an array'}); refusing to publish.`);
  }
  if (!Array.isArray(rawCollections)) throw new Error('collections.json is not an array; refusing to publish.');

  const products = rawProducts.map(cleanProduct).filter(Boolean);
  if (products.length < rawProducts.length * 0.95) {
    throw new Error(`Only ${products.length}/${rawProducts.length} products passed image/title validation; refusing to publish.`);
  }

  if (!getApps().length) initializeApp({ credential: applicationDefault(), projectId: PROJECT_ID });
  const db = getFirestore();
  const metaRef = db.doc('fashionCatalogMeta/current');
  const previousMetaSnap = await metaRef.get();

  // Publish product documents in batches. No prices or inventory fields are written.
  for (let i = 0; i < products.length; i += BATCH_SIZE) {
    const batch = db.batch();
    for (const product of products.slice(i, i + BATCH_SIZE)) {
      batch.set(db.doc(`fashionCatalogProducts/${product.id}`), product, { merge: true });
    }
    await batch.commit();
  }

  for (let i = 0; i < rawCollections.length; i += BATCH_SIZE) {
    const batch = db.batch();
    for (const c of rawCollections.slice(i, i + BATCH_SIZE)) {
      const id = String(c?.id || c?.handle || `collection-${i}`);
      batch.set(db.doc(`fashionCatalogCollections/${id}`), {
        id,
        title: String(c?.title || c?.name || ''),
        handle: String(c?.handle || ''),
        url: String(c?.url || ''),
        imageUrl: String(c?.image?.url || c?.image_url || ''),
        productCount: Number(c?.products_count || c?.product_count || 0),
        active: true
      }, { merge: true });
    }
    await batch.commit();
  }

  await metaRef.set({
    source: 'Livostyle public open-data catalogue',
    sourceLastSynced: String(stats.last_synced),
    sourceProductCount: rawProducts.length,
    importedProductCount: products.length,
    importedCollectionCount: rawCollections.length,
    lastAttemptAt: FieldValue.serverTimestamp(),
    lastSuccessfulSyncAt: FieldValue.serverTimestamp(),
    status: 'success',
    purpose: 'fashion discovery and inspiration; no purchase or price display',
    previousSuccessfulSyncAt: previousMetaSnap.exists
      ? (previousMetaSnap.data().lastSuccessfulSyncAt || null)
      : null
  }, { merge: true });

  console.log(`Published ${products.length} products and ${rawCollections.length} collections. Source snapshot: ${stats.last_synced}. Prices and stock fields were excluded.`);
}

main().catch(error => {
  console.error(error?.stack || error);
  process.exitCode = 1;
});
