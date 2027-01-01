// Shared gallery category helpers for the public gallery and the admin portal.
// Live categories are stored in Firestore (gallery_categories). Built-in extras
// are merged in when missing so the admin checklist, public filters, and the
// homepage Corporate & Events theme stay in sync without rewriting existing data.

export const BUILTIN_GALLERY_CATEGORIES = [
    { slug: 'corporate', label: 'Corporate & Events', sort_order: 8 }
];

export function withBuiltinGalleryCategories(categories) {
    const list = Array.isArray(categories) ? categories.slice() : [];

    for (const builtin of BUILTIN_GALLERY_CATEGORIES) {
        const exists = list.some(cat =>
            cat.slug === builtin.slug ||
            String(cat.label || '').trim().toLowerCase() === builtin.label.toLowerCase()
        );
        if (!exists) {
            list.push({ id: builtin.slug, ...builtin });
        }
    }

    const orderOf = (cat) => {
        const n = Number(cat.sort_order);
        return Number.isFinite(n) ? n : 999;
    };
    return list.sort((a, b) => orderOf(a) - orderOf(b));
}

export function selectableGalleryCategories(categories) {
    return withBuiltinGalleryCategories(categories).filter(cat => cat.slug !== 'all');
}

export function findGalleryCategoryForTheme(categories, themeParam) {
    if (!themeParam) return null;
    const theme = String(themeParam).trim().toLowerCase();
    return (categories || []).find(cat => cat.slug === theme)
        || (categories || []).find(cat =>
            String(cat.label || '').trim().toLowerCase().replace(/\s+/g, '-') === theme
        )
        || null;
}
