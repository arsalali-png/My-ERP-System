/**
 * Multi-tenant scoping - the server-side half of the company selector in the
 * header bar.
 *
 * A SUPERADMIN is unrestricted. Any other account only sees records belonging
 * to its own company, plus unassigned ("null") legacy records that predate
 * tenant tagging, so upgrading does not hide existing data.
 */

/** Mongo filter for list queries. Returns {} for an unrestricted reader. */
function scopeFilter(req) {
    if (!req.user || req.user.role === 'SUPERADMIN') return {};
    return { company: { $in: [null, req.user.company] } };
}

/** Stamps the acting user's company onto a newly created record. */
function applyScope(record, req) {
    if (record && !record.company && req.user && req.user.role !== 'SUPERADMIN') {
        record.company = req.user.company;
    }
    return record;
}

module.exports = { scopeFilter, applyScope };