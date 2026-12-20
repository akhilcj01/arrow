import type { Category, Retailer, RetailerId } from './types';

const EVERYTHING: Category[] = [
  'electronics-accessories', 'electronics', 'health', 'personal-care', 'beauty', 'baby',
  'pet', 'household', 'cleaning', 'paper', 'office', 'toys', 'party', 'snacks',
  'beverages', 'dry-goods', 'dairy-frozen', 'hardware', 'auto', 'garden', 'apparel', 'sporting',
];

const DRUGSTORE: Category[] = [
  'health', 'personal-care', 'beauty', 'baby', 'household', 'cleaning', 'paper',
  'party', 'snacks', 'beverages', 'electronics-accessories', 'office', 'dairy-frozen',
];

const GROCERY: Category[] = [
  'snacks', 'beverages', 'dry-goods', 'dairy-frozen', 'personal-care', 'health',
  'cleaning', 'paper', 'pet', 'party',
];

export const RETAILERS: Record<RetailerId, Retailer> = {
  target: {
    id: 'target', name: 'Target', mark: 'T', color: '#CC0000', onColor: '#ffffff',
    priceIndex: 1.0, supportsHold: true, supportsCurbside: true, floorplanId: 'bigbox',
    carries: EVERYTHING.filter((c) => c !== 'hardware'),
  },
  walmart: {
    id: 'walmart', name: 'Walmart', mark: 'W', color: '#0071CE', onColor: '#ffffff',
    priceIndex: 0.93, supportsHold: false, supportsCurbside: true, floorplanId: 'bigbox',
    carries: EVERYTHING,
  },
  bestbuy: {
    id: 'bestbuy', name: 'Best Buy', mark: 'BB', color: '#003B64', onColor: '#FFE000',
    priceIndex: 1.06, supportsHold: true, supportsCurbside: true, floorplanId: 'electronics',
    carries: ['electronics', 'electronics-accessories', 'household', 'office', 'toys'],
  },
  cvs: {
    id: 'cvs', name: 'CVS', mark: 'CV', color: '#CC0000', onColor: '#ffffff',
    priceIndex: 1.22, supportsHold: false, supportsCurbside: false, floorplanId: 'pharmacy',
    carries: DRUGSTORE,
  },
  walgreens: {
    id: 'walgreens', name: 'Walgreens', mark: 'WG', color: '#E01A2B', onColor: '#ffffff',
    priceIndex: 1.19, supportsHold: false, supportsCurbside: true, floorplanId: 'pharmacy',
    carries: DRUGSTORE,
  },
  homedepot: {
    id: 'homedepot', name: 'Home Depot', mark: 'HD', color: '#F96302', onColor: '#ffffff',
    priceIndex: 0.98, supportsHold: true, supportsCurbside: true, floorplanId: 'hardware',
    carries: ['hardware', 'garden', 'auto', 'household', 'cleaning', 'electronics-accessories', 'office'],
  },
  wholefoods: {
    id: 'wholefoods', name: 'Whole Foods', mark: 'WF', color: '#00674B', onColor: '#ffffff',
    priceIndex: 1.31, supportsHold: false, supportsCurbside: false, floorplanId: 'pharmacy',
    carries: GROCERY,
    // Shares the small-format plan; these two fixtures would otherwise read wrong.
    fixtureLabels: { 'rx-counter': 'Prepared Foods', photo: 'Bakery' },
  },
};

export const getRetailer = (id: RetailerId) => RETAILERS[id];

export const carries = (id: RetailerId, category: Category) =>
  RETAILERS[id].carries.includes(category);
