const { pool } = require('./pool');

// ── Helpers ──────────────────────────────────────────────────────────

/**
 * Convert a snake_case DB row to a camelCase JS user object.
 * JSON-parses encrypted TEXT fields back to {iv, encryptedData} objects.
 */
function dbRowToUser(row) {
    if (!row) return null;
    const user = {
        id:              Number(row.id),
        username:        row.username,
        passwordHash:    row.password_hash,
        role:            row.role,
        email:           parseJsonField(row.email),
        geminiApiKey:    parseJsonField(row.gemini_api_key),
        openaiApiKey:    parseJsonField(row.openai_api_key),
        anthropicApiKey: parseJsonField(row.anthropic_api_key),
        claudeOauthToken: parseJsonField(row.claude_oauth_token),
        githubCopilotToken: parseJsonField(row.github_copilot_token),
        totpSecret:      parseJsonField(row.totp_secret),
        totpEnabled:     row.totp_enabled,
        backupCodes:     row.backup_codes || [],
        aiProvider:      row.ai_provider,
        aiModel:         row.ai_model,
        webSearchEnabled: !!row.web_search_enabled,
        partnerId:       row.partner_id != null ? Number(row.partner_id) : null,
        partnerLinkedAt: row.partner_linked_at ? row.partner_linked_at.toISOString() : null,
        isActive:        row.is_active,
        createdAt:       row.created_at ? row.created_at.toISOString() : null,
        updatedAt:       row.updated_at ? row.updated_at.toISOString() : null
    };
    return user;
}

function dbRowToEntry(row) {
    if (!row) return null;
    return {
        id:              Number(row.id),
        userId:          Number(row.user_id),
        month:           row.month,
        type:            row.type,
        amount:          parseFloat(row.amount),
        description:     row.description,
        tags:            row.tags || [],
        isCoupleExpense: row.is_couple_expense,
        createdAt:       row.created_at ? row.created_at.toISOString() : null,
        updatedAt:       row.updated_at ? row.updated_at.toISOString() : null
    };
}

function parseJsonField(val) {
    if (val == null) return null;
    if (typeof val === 'object') return val;
    try {
        return JSON.parse(val);
    } catch (err) {
        // Don't log anything derived from `val` — this helper runs on every
        // encrypted credential column on user reads. V8's JSON.parse
        // SyntaxError message embeds the unexpected token plus a snippet
        // of the input (e.g. `Unexpected token 'x', "abc" is not valid
        // JSON`), so even `err.message` / `err.stack` would reintroduce
        // the taint CodeQL flagged in alerts #6 / #13. Log a static label
        // plus the error class name only.
        console.error('Failed to parse JSON field:', (err && err.name) || 'Error');
        return null;
    }
}

function stringifyJsonField(val) {
    if (val == null) return null;
    if (typeof val === 'string') return val;
    return JSON.stringify(val);
}

// ── User Queries ─────────────────────────────────────────────────────

async function findUserByUsername(username) {
    const { rows } = await pool.query(
        'SELECT * FROM users WHERE LOWER(username) = LOWER($1)',
        [username]
    );
    return dbRowToUser(rows[0]);
}

async function findUserById(id) {
    try {
        const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
        return dbRowToUser(rows[0]);
    } catch (err) {
        console.error(`DB findUserById failed: id=${id} — ${err.message}`);
        throw err;
    }
}

async function getAllUsers() {
    const { rows } = await pool.query('SELECT * FROM users ORDER BY id');
    return rows.map(dbRowToUser);
}

async function getEntriesCountByUser() {
    const { rows } = await pool.query(
        'SELECT user_id, COUNT(*)::int AS count FROM entries GROUP BY user_id'
    );
    const map = {};
    for (const row of rows) map[Number(row.user_id)] = row.count;
    return map;
}

async function createUser(fields) {
    const { rows } = await pool.query(
        `INSERT INTO users (username, password_hash, role, email, gemini_api_key, openai_api_key,
         anthropic_api_key, claude_oauth_token, github_copilot_token, totp_secret, totp_enabled, backup_codes, ai_provider, ai_model,
         partner_id, partner_linked_at, is_active, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
        [
            fields.username,
            fields.passwordHash,
            fields.role || 'user',
            stringifyJsonField(fields.email),
            stringifyJsonField(fields.geminiApiKey),
            stringifyJsonField(fields.openaiApiKey),
            stringifyJsonField(fields.anthropicApiKey),
            stringifyJsonField(fields.claudeOauthToken),
            stringifyJsonField(fields.githubCopilotToken),
            stringifyJsonField(fields.totpSecret),
            fields.totpEnabled || false,
            fields.backupCodes || [],
            fields.aiProvider || null,
            fields.aiModel || null,
            fields.partnerId || null,
            fields.partnerLinkedAt || null,
            fields.isActive !== undefined ? fields.isActive : true,
            fields.createdAt || new Date().toISOString(),
            fields.updatedAt || new Date().toISOString()
        ]
    );
    return dbRowToUser(rows[0]);
}

async function registerWithInviteCode(inviteCode, userFields) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        // Atomically consume the invite code
        const { rowCount } = await client.query(
            `UPDATE invite_codes SET is_used = TRUE, used_at = NOW()
             WHERE code = $1 AND is_used = FALSE`,
            [inviteCode.toUpperCase()]
        );
        if (rowCount === 0) {
            await client.query('ROLLBACK');
            return null;
        }
        // Create the user
        const { rows } = await client.query(
            `INSERT INTO users (username, password_hash, role, email, totp_secret, totp_enabled, backup_codes, is_active)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
            [
                userFields.username,
                userFields.passwordHash,
                userFields.role || 'user',
                stringifyJsonField(userFields.email),
                stringifyJsonField(userFields.totpSecret),
                userFields.totpEnabled || false,
                userFields.backupCodes || [],
                userFields.isActive !== undefined ? userFields.isActive : true
            ]
        );
        const newUser = dbRowToUser(rows[0]);
        // Set used_by on the invite code
        await client.query(
            'UPDATE invite_codes SET used_by = $1 WHERE code = $2',
            [newUser.id, inviteCode.toUpperCase()]
        );
        await client.query('COMMIT');
        return newUser;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

// Column allowlist for dynamic SET
const USER_COLUMN_MAP = {
    username:        'username',
    passwordHash:    'password_hash',
    role:            'role',
    email:           { col: 'email',             json: true },
    geminiApiKey:    { col: 'gemini_api_key',    json: true },
    openaiApiKey:    { col: 'openai_api_key',    json: true },
    anthropicApiKey: { col: 'anthropic_api_key', json: true },
    claudeOauthToken: { col: 'claude_oauth_token', json: true },
    githubCopilotToken: { col: 'github_copilot_token', json: true },
    totpSecret:      { col: 'totp_secret',       json: true },
    totpEnabled:     'totp_enabled',
    backupCodes:     'backup_codes',
    aiProvider:      'ai_provider',
    aiModel:         'ai_model',
    webSearchEnabled: 'web_search_enabled',
    partnerId:       'partner_id',
    partnerLinkedAt: 'partner_linked_at',
    isActive:        'is_active',
    updatedAt:       'updated_at'
};

async function updateUser(userId, updates) {
    const setClauses = [];
    const values = [];
    let paramIndex = 1;

    for (const [jsKey, value] of Object.entries(updates)) {
        const mapping = USER_COLUMN_MAP[jsKey];
        if (!mapping) continue;

        let col, val;
        if (typeof mapping === 'string') {
            col = mapping;
            val = value;
        } else {
            col = mapping.col;
            val = mapping.json ? stringifyJsonField(value) : value;
        }
        setClauses.push(`${col} = $${paramIndex}`);
        values.push(val);
        paramIndex++;
    }

    if (setClauses.length === 0) return null;

    values.push(userId);
    const { rows } = await pool.query(
        `UPDATE users SET ${setClauses.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
        values
    );
    return dbRowToUser(rows[0]);
}

async function deleteUser(userId) {
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
}

async function linkCouple(id1, id2, linkedAt) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(
            'UPDATE users SET partner_id = $1, partner_linked_at = $2, updated_at = $2 WHERE id = $3',
            [id2, linkedAt, id1]
        );
        await client.query(
            'UPDATE users SET partner_id = $1, partner_linked_at = $2, updated_at = $2 WHERE id = $3',
            [id1, linkedAt, id2]
        );
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

async function unlinkCouple(userId) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        // Get partner ID first
        const { rows } = await client.query('SELECT partner_id FROM users WHERE id = $1', [userId]);
        const partnerId = rows[0]?.partner_id;

        const now = new Date().toISOString();
        await client.query(
            'UPDATE users SET partner_id = NULL, partner_linked_at = NULL, updated_at = $1 WHERE id = $2',
            [now, userId]
        );
        if (partnerId) {
            await client.query(
                'UPDATE users SET partner_id = NULL, partner_linked_at = NULL, updated_at = $1 WHERE id = $2',
                [now, partnerId]
            );
        }
        await client.query('COMMIT');
        const affected = [userId];
        if (partnerId) affected.push(Number(partnerId));
        return affected;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

async function getActiveAdminCount() {
    const { rows } = await pool.query(
        "SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin' AND is_active = TRUE"
    );
    return rows[0].count;
}

async function getAdminCount() {
    const { rows } = await pool.query(
        "SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin'"
    );
    return rows[0].count;
}

// ── Entry Queries ────────────────────────────────────────────────────

async function getEntriesByUser(userId, month) {
    if (month) {
        const { rows } = await pool.query(
            'SELECT * FROM entries WHERE user_id = $1 AND month = $2 ORDER BY id',
            [userId, month]
        );
        return rows.map(dbRowToEntry);
    }
    const { rows } = await pool.query(
        'SELECT * FROM entries WHERE user_id = $1 ORDER BY id',
        [userId]
    );
    return rows.map(dbRowToEntry);
}

async function getCoupleEntries(userId, partnerId, month) {
    if (month) {
        const { rows } = await pool.query(
            'SELECT * FROM entries WHERE is_couple_expense = TRUE AND user_id = ANY($1) AND month = $2 ORDER BY id',
            [[userId, partnerId], month]
        );
        return rows.map(dbRowToEntry);
    }
    const { rows } = await pool.query(
        'SELECT * FROM entries WHERE is_couple_expense = TRUE AND user_id = ANY($1) ORDER BY id',
        [[userId, partnerId]]
    );
    return rows.map(dbRowToEntry);
}

// Fetches ONLY the partner's couple-flagged entries — used by the AI
// chat agent's loadChatEntries() to avoid re-fetching the current
// user's couple rows that getEntriesByUser already returned.
async function getPartnerCoupleEntries(partnerId, month) {
    if (month) {
        const { rows } = await pool.query(
            'SELECT * FROM entries WHERE user_id = $1 AND is_couple_expense = TRUE AND month = $2 ORDER BY id',
            [partnerId, month]
        );
        return rows.map(dbRowToEntry);
    }
    const { rows } = await pool.query(
        'SELECT * FROM entries WHERE user_id = $1 AND is_couple_expense = TRUE ORDER BY id',
        [partnerId]
    );
    return rows.map(dbRowToEntry);
}

async function getIndividualEntries(userId, month) {
    if (month) {
        const { rows } = await pool.query(
            'SELECT * FROM entries WHERE user_id = $1 AND is_couple_expense = FALSE AND month = $2 ORDER BY id',
            [userId, month]
        );
        return rows.map(dbRowToEntry);
    }
    const { rows } = await pool.query(
        'SELECT * FROM entries WHERE user_id = $1 AND is_couple_expense = FALSE ORDER BY id',
        [userId]
    );
    return rows.map(dbRowToEntry);
}

/**
 * "My Share" view: user's own individual (non-couple) entries + all couple
 * entries from either partner, with couple amounts divided by 2 so the total
 * reflects the user's fair share of household finances.
 *
 * The halving happens here (server-side) so callers/frontend can treat the
 * returned rows like any other entry list. Rows still carry their real `id`
 * and `userId`, and `isCoupleExpense` is preserved so the UI can decorate
 * halved rows and disable edit/delete on them.
 */
// Half-away-from-zero rounding used by both getMyShareEntries and
// getEntriesForExport when splitting couple amounts. Keeps per-row
// display via .toFixed(2) and aggregate totals consistent — the trade-
// off being that summing many odd-cent couple entries can drift by up
// to 1 cent per entry vs. the mathematical half, which we accept to
// avoid sub-cent floats (e.g. 10.01 / 2 = 5.005 → "5.00" with IEEE-754
// rounding).
function halveCoupleAmount(amount) {
    const halved = amount / 2;
    return Math.round((halved + Number.EPSILON) * 100) / 100;
}

async function getMyShareEntries(userId, partnerId, month) {
    const params = month ? [userId, partnerId, month] : [userId, partnerId];
    const sql = month
        ? `SELECT * FROM entries
           WHERE month = $3
             AND (
               (user_id = $1 AND is_couple_expense = FALSE)
               OR (user_id = ANY(ARRAY[$1, $2]::bigint[]) AND is_couple_expense = TRUE)
             )
           ORDER BY id`
        : `SELECT * FROM entries
           WHERE
             (user_id = $1 AND is_couple_expense = FALSE)
             OR (user_id = ANY(ARRAY[$1, $2]::bigint[]) AND is_couple_expense = TRUE)
           ORDER BY id`;
    const { rows } = await pool.query(sql, params);
    return rows.map(row => {
        const entry = dbRowToEntry(row);
        if (entry.isCoupleExpense) {
            entry.amount = halveCoupleAmount(entry.amount);
        }
        return entry;
    });
}

/**
 * Aggregates behind the dashboard Coverage tile (v4.1): the all-time
 * balance of one account scope plus its expenses inside a month window.
 * The caller (GET /api/metrics/coverage) picks the scope; the division
 * into "months of coverage" happens on the client so the formula lives
 * in exactly one place.
 *
 * Scope selection mirrors the per-view entry helpers above:
 *   coupleOnly = null  → every entry of `userIds` (individual, no partner)
 *   coupleOnly = false → non-shared entries only  (individual, with partner)
 *   coupleOnly = true  → shared entries only      (shared account, both partners)
 *
 * @param {object}   opts
 * @param {number[]} opts.userIds     owner ids to include
 * @param {boolean|null} opts.coupleOnly  see above
 * @param {string}   opts.start       window start, YYYY-MM (inclusive)
 * @param {string}   opts.end         window end, YYYY-MM (inclusive)
 * @param {string}   [opts.current]   month in progress, YYYY-MM. Its expenses
 *                                    come back as `currentExpenses` — what the
 *                                    client averages over when the account has
 *                                    no entry on or before `end` yet.
 * @returns {Promise<{balance:number, windowExpenses:number, currentExpenses:number, firstMonth:string|null}>}
 */
async function getCoverageAggregates({ userIds, coupleOnly, start, end, current }) {
    const params = [userIds, start, end, current || null];
    let scopeFilter = '';
    if (coupleOnly === true || coupleOnly === false) {
        params.push(coupleOnly);
        scopeFilter = ` AND is_couple_expense = $${params.length}`;
    }
    // `month` is zero-padded YYYY-MM text, so lexical BETWEEN is a correct
    // chronological range test (same assumption as getEntriesForExport).
    const { rows } = await pool.query(
        `SELECT
            COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE -amount END), 0) AS balance,
            COALESCE(SUM(amount) FILTER (WHERE type = 'expense' AND month BETWEEN $2 AND $3), 0) AS window_expenses,
            COALESCE(SUM(amount) FILTER (WHERE type = 'expense' AND month = $4::text), 0) AS current_expenses,
            MIN(month) AS first_month
         FROM entries
         WHERE user_id = ANY($1::bigint[])${scopeFilter}`,
        params
    );
    const row = rows[0] || {};
    return {
        balance: parseFloat(row.balance) || 0,
        windowExpenses: parseFloat(row.window_expenses) || 0,
        currentExpenses: parseFloat(row.current_expenses) || 0,
        firstMonth: row.first_month || null
    };
}

/**
 * Single-query report-export fetch (issue #97).
 *
 * Replaces the previous "fetch full history, then filter in Node" pattern
 * used by /api/reports/export. Builds one parametrized SQL with WHERE
 * clauses for view-mode-derived couple/individual scoping plus the user-
 * supplied start/end/type/categories filters, so the DB returns only the
 * rows the report needs. The existing per-view helpers
 * (getEntriesByUser / getCoupleEntries / getMyShareEntries /
 * getIndividualEntries) are left in place for non-export call sites such
 * as the budgets / dashboard paths that still pass a single `month`.
 *
 * View-mode dispatch matches fetchEntriesForReport() in server.js:
 *   combined + partner   → both users' couple-flagged entries
 *   myshare  + partner   → own non-couple + both users' couple (halved JS-side)
 *   myshare  no partner  → own non-couple only
 *   individual + partner → own non-couple only
 *   individual no partner / other → all user's entries
 *
 * Ordering matches the previous flow: SQL ORDER BY id then JS month
 * stable-sort produced (month ASC, id ASC); we do that directly here.
 *
 * @param {number}   userId
 * @param {number|null} partnerId
 * @param {string}   viewMode  'individual' | 'combined' | 'myshare' | other
 * @param {object}   filters
 * @param {string|null} filters.start         YYYY-MM (inclusive) or null
 * @param {string|null} filters.end           YYYY-MM (inclusive) or null
 * @param {string|null} filters.typeFilter    'income' | 'expense' | 'all' / null
 * @param {string[]|null} filters.categorySlugs  slugs to overlap on; null/[] = no filter
 * @returns {Promise<object[]>} entries with same shape as the per-view helpers
 */
async function getEntriesForExport(userId, partnerId, viewMode, filters) {
    const { start, end, typeFilter, categorySlugs } = filters || {};
    const params = [];
    const hasPartner = partnerId != null;
    let baseWhere;

    if (viewMode === 'combined' && hasPartner) {
        params.push([userId, partnerId]);
        baseWhere = `is_couple_expense = TRUE AND user_id = ANY($${params.length}::bigint[])`;
    } else if (viewMode === 'myshare' && hasPartner) {
        params.push(userId);
        const pUser = params.length;
        params.push(partnerId);
        const pPartner = params.length;
        baseWhere = `((user_id = $${pUser} AND is_couple_expense = FALSE)`
            + ` OR (user_id = ANY(ARRAY[$${pUser}, $${pPartner}]::bigint[]) AND is_couple_expense = TRUE))`;
    } else if (viewMode === 'myshare') {
        // myshare without a partner collapses to own non-couple only (mirrors
        // fetchEntriesForReport → getIndividualEntries).
        params.push(userId);
        baseWhere = `user_id = $${params.length} AND is_couple_expense = FALSE`;
    } else if (viewMode === 'individual' && hasPartner) {
        params.push(userId);
        baseWhere = `user_id = $${params.length} AND is_couple_expense = FALSE`;
    } else {
        // individual without a partner (or any unknown viewMode) → all of the
        // user's entries, including legacy couple-flagged rows from a former
        // partnership. Mirrors the getEntriesByUser fallback in
        // fetchEntriesForReport.
        params.push(userId);
        baseWhere = `user_id = $${params.length}`;
    }

    const conds = [baseWhere];
    if (start) {
        params.push(start);
        conds.push(`month >= $${params.length}`);
    }
    if (end) {
        params.push(end);
        conds.push(`month <= $${params.length}`);
    }
    if (typeFilter && typeFilter !== 'all') {
        params.push(typeFilter);
        conds.push(`type = $${params.length}`);
    }
    if (Array.isArray(categorySlugs) && categorySlugs.length > 0) {
        params.push(categorySlugs);
        conds.push(`tags && $${params.length}::text[]`);
    }

    const sql = `SELECT * FROM entries WHERE ${conds.join(' AND ')} ORDER BY month ASC, id ASC`;
    const { rows } = await pool.query(sql, params);

    const halveCouple = viewMode === 'myshare' && hasPartner;
    return rows.map(row => {
        const entry = dbRowToEntry(row);
        if (halveCouple && entry.isCoupleExpense) {
            entry.amount = halveCoupleAmount(entry.amount);
        }
        return entry;
    });
}

async function getEntryByIdAndUser(entryId, userId) {
    const { rows } = await pool.query(
        'SELECT * FROM entries WHERE id = $1 AND user_id = $2',
        [entryId, userId]
    );
    return dbRowToEntry(rows[0]);
}

/**
 * Find an existing entry that exactly matches the given candidate for
 * duplicate detection during bulk upload.
 *
 * Match criteria (per issue #50):
 *   - same month (YYYY-MM)
 *   - same type (income/expense)
 *   - same amount (compared rounded to 2 decimals using Postgres NUMERIC semantics)
 *   - same description after normalization: trim + lowercase + collapse runs
 *     of whitespace (incl. tabs/newlines) into single spaces
 *
 * Tags/category are intentionally ignored.
 *
 * Scope: searches the candidate user's own entries. If `partnerId` is
 * provided, also searches the partner's couple-expense entries (since a
 * couple expense recorded by either partner shows up in shared views, so
 * re-adding the same line by the other partner would still be a duplicate).
 *
 * Returns the first matching entry as a JS object, or `null` if none.
 */
function normalizeDescriptionForDuplicateMatch(description) {
    return String(description).trim().toLowerCase().replace(/\s+/g, ' ');
}

// Convert an incoming amount (string or number) to a string suitable for a
// Postgres NUMERIC parameter — WITHOUT any JS-side rounding. Strings that
// look like decimals are passed through verbatim; numbers are serialized
// directly via String() (which preserves their exact IEEE-754 decimal form,
// e.g. 0.1+0.2 → "0.30000000000000004"). Postgres parses the result into
// NUMERIC and the caller is responsible for any rounding semantics in SQL
// (e.g. `ROUND($::numeric, 2)`), avoiding all JS rounding pitfalls.
function toAmountParam(amount) {
    if (amount == null) return null;
    if (typeof amount === 'string') {
        const trimmed = amount.trim();
        if (trimmed === '') return null;
        // Accept either a plain decimal or the textual form of a JS number;
        // pass through verbatim so Postgres does the parsing exactly.
        const n = Number(trimmed);
        if (!Number.isFinite(n)) return null;
        return trimmed;
    }
    if (typeof amount === 'number' && Number.isFinite(amount)) {
        return String(amount);
    }
    const n = Number(amount);
    return Number.isFinite(n) ? String(n) : null;
}

async function findDuplicateEntry(userId, { month, type, amount, description }, partnerId = null) {
    if (!userId || !month || !type || amount == null || description == null) {
        return null;
    }
    const normalizedDescription = normalizeDescriptionForDuplicateMatch(description);
    if (!normalizedDescription) return null;
    const amountParam = toAmountParam(amount);
    if (amountParam == null) return null;

    // Build user_id filter: either just the user, or the user + partner's couple expenses.
    // We always allow the candidate user's own entries (any couple flag).
    // If partnerId given, additionally allow partner's entries flagged is_couple_expense.
    const params = [userId, month, type, amountParam, normalizedDescription];
    let userFilter = 'user_id = $1';
    if (partnerId) {
        params.push(partnerId);
        userFilter = '(user_id = $1 OR (user_id = $6 AND is_couple_expense = TRUE))';
    }

    // entries.amount is stored as NUMERIC(15,2). We round the *candidate*
    // amount to 2dp in SQL (round-half-away-from-zero, same semantics
    // Postgres uses when storing into NUMERIC(15,2)), guaranteeing the
    // comparison matches what `INSERT ... amount $...` would have stored.
    const sql = `
        SELECT * FROM entries
        WHERE ${userFilter}
          AND month = $2
          AND type = $3
          AND amount = ROUND($4::numeric, 2)
          AND regexp_replace(LOWER(BTRIM(description)), '\\s+', ' ', 'g') = $5
        ORDER BY id
        LIMIT 1
    `;
    const { rows } = await pool.query(sql, params);
    return dbRowToEntry(rows[0]);
}

/**
 * Batched duplicate lookup for many candidates in a single query.
 *
 * `candidates` is an array of objects shaped like:
 *   { month, type, amount, description, partnerId? }
 * `partnerId` may be null/undefined to scope that row to the user only,
 * or a numeric partner id to additionally include the partner's
 * couple-flagged entries (mirrors findDuplicateEntry's semantics).
 *
 * Returns a Map keyed by candidate index → first matching existing entry
 * (as a JS object via dbRowToEntry). Indices with no match are absent.
 *
 * Invalid candidates (missing/bad fields) are silently skipped.
 */
async function findBulkDuplicateEntries(userId, candidates) {
    const result = new Map();
    if (!userId || !Array.isArray(candidates) || candidates.length === 0) {
        return result;
    }

    const indices = [];
    const months = [];
    const types = [];
    const amounts = [];
    const descriptions = [];
    const partnerIds = [];

    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i] || {};
        if (!c.month || !c.type || c.amount == null || c.description == null) continue;
        const normalizedDescription = normalizeDescriptionForDuplicateMatch(c.description);
        if (!normalizedDescription) continue;
        const amountParam = toAmountParam(c.amount);
        if (amountParam == null) continue;

        indices.push(i);
        months.push(c.month);
        types.push(c.type);
        amounts.push(amountParam);
        descriptions.push(normalizedDescription);
        partnerIds.push(c.partnerId != null ? c.partnerId : null);
    }

    if (indices.length === 0) return result;

    // Notes on parameter casts:
    // - $2::int[]    candidate row index (0..N-1, safely fits int)
    // - $5::numeric[] amount strings — rounded to 2dp in the JOIN below so
    //                 comparison matches what NUMERIC(15,2) would have stored
    // - $7::bigint[] partner_id matches users.id BIGINT (avoid int overflow)
    const sql = `
        WITH candidates AS (
            SELECT * FROM unnest(
                $2::int[], $3::text[], $4::text[], $5::numeric[], $6::text[], $7::bigint[]
            ) AS c(idx, month, type, amount, ndesc, partner_id)
        )
        SELECT DISTINCT ON (c.idx) c.idx AS candidate_index, e.*
        FROM candidates c
        JOIN entries e ON
            (e.user_id = $1
             OR (c.partner_id IS NOT NULL AND e.user_id = c.partner_id AND e.is_couple_expense = TRUE))
            AND e.month = c.month
            AND e.type = c.type
            AND e.amount = ROUND(c.amount, 2)
            AND regexp_replace(LOWER(BTRIM(e.description)), '\\s+', ' ', 'g') = c.ndesc
        ORDER BY c.idx, e.id
    `;
    const { rows } = await pool.query(sql, [
        userId, indices, months, types, amounts, descriptions, partnerIds
    ]);
    for (const row of rows) {
        const idx = row.candidate_index;
        delete row.candidate_index;
        result.set(idx, dbRowToEntry(row));
    }
    return result;
}

async function createEntry({ userId, month, type, amount, description, tags, isCoupleExpense }) {
    try {
        const { rows } = await pool.query(
            `INSERT INTO entries (user_id, month, type, amount, description, tags, is_couple_expense)
             VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
            [userId, month, type, amount, description, tags || [], isCoupleExpense || false]
        );
        return dbRowToEntry(rows[0]);
    } catch (err) {
        console.error(`DB createEntry failed: userId=${userId} month=${month} type=${type} amount=${amount} — ${err.message}`);
        throw err;
    }
}

const ENTRY_COL_MAP = {
    month:           'month',
    type:            'type',
    amount:          'amount',
    description:     'description',
    tags:            'tags',
    isCoupleExpense: 'is_couple_expense'
};

async function updateEntry(entryId, userId, fields) {
    const setClauses = [];
    const values = [];
    let paramIndex = 1;

    for (const [jsKey, value] of Object.entries(fields)) {
        const col = ENTRY_COL_MAP[jsKey];
        if (!col) continue;
        setClauses.push(`${col} = $${paramIndex}`);
        values.push(value);
        paramIndex++;
    }

    if (setClauses.length === 0) return null;

    setClauses.push(`updated_at = NOW()`);
    values.push(entryId, userId);
    try {
        const { rows } = await pool.query(
            `UPDATE entries SET ${setClauses.join(', ')} WHERE id = $${paramIndex} AND user_id = $${paramIndex + 1} RETURNING *`,
            values
        );
        return dbRowToEntry(rows[0]);
    } catch (err) {
        console.error(`DB updateEntry failed: entryId=${entryId} userId=${userId} — ${err.message}`);
        throw err;
    }
}

async function deleteEntry(entryId, userId) {
    try {
        const { rowCount } = await pool.query(
            'DELETE FROM entries WHERE id = $1 AND user_id = $2',
            [entryId, userId]
        );
        return rowCount > 0;
    } catch (err) {
        console.error(`DB deleteEntry failed: entryId=${entryId} userId=${userId} — ${err.message}`);
        throw err;
    }
}

// ── Invite Code Queries ──────────────────────────────────────────────

async function findInviteCode(code) {
    const { rows } = await pool.query(
        'SELECT * FROM invite_codes WHERE code = $1',
        [code.toUpperCase()]
    );
    if (!rows[0]) return null;
    const row = rows[0];
    return {
        code:      row.code,
        createdAt: row.created_at ? row.created_at.toISOString() : null,
        createdBy: row.created_by,
        isUsed:    row.is_used,
        usedAt:    row.used_at ? row.used_at.toISOString() : null,
        usedBy:    row.used_by != null ? Number(row.used_by) : null
    };
}

async function createInviteCode(code, createdBy) {
    const { rows } = await pool.query(
        'INSERT INTO invite_codes (code, created_by) VALUES ($1, $2) RETURNING *',
        [code, String(createdBy)]
    );
    const row = rows[0];
    return {
        code:      row.code,
        createdAt: row.created_at.toISOString(),
        createdBy: row.created_by,
        isUsed:    row.is_used,
        usedAt:    null,
        usedBy:    null
    };
}

async function createInviteCodeIfNotExists(code, createdBy) {
    const { rows } = await pool.query(
        'INSERT INTO invite_codes (code, created_by) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING *',
        [code, String(createdBy)]
    );
    if (!rows[0]) return null;
    const row = rows[0];
    return {
        code:      row.code,
        createdAt: row.created_at.toISOString(),
        createdBy: row.created_by,
        isUsed:    row.is_used,
        usedAt:    null,
        usedBy:    null
    };
}

async function consumeInviteCode(code, usedBy) {
    const { rowCount } = await pool.query(
        `UPDATE invite_codes SET is_used = TRUE, used_at = NOW(), used_by = $1
         WHERE code = $2 AND is_used = FALSE`,
        [usedBy, code.toUpperCase()]
    );
    return rowCount > 0;
}

async function rollbackInviteCode(code) {
    await pool.query(
        'UPDATE invite_codes SET is_used = FALSE, used_at = NULL WHERE code = $1 AND used_by IS NULL',
        [code.toUpperCase()]
    );
}

async function deleteInviteCode(code) {
    await pool.query('DELETE FROM invite_codes WHERE code = $1', [code.toUpperCase()]);
}

async function getAllInviteCodes() {
    const { rows } = await pool.query('SELECT * FROM invite_codes ORDER BY created_at DESC');
    return rows.map(row => ({
        code:      row.code,
        createdAt: row.created_at ? row.created_at.toISOString() : null,
        createdBy: row.created_by,
        isUsed:    row.is_used,
        usedAt:    row.used_at ? row.used_at.toISOString() : null,
        usedBy:    row.used_by != null ? Number(row.used_by) : null
    }));
}

// ── Couple Queries ───────────────────────────────────────────────────

async function getCouples() {
    const { rows } = await pool.query(
        `SELECT u1.id AS u1_id, u1.username AS u1_username,
                u2.id AS u2_id, u2.username AS u2_username,
                u1.partner_linked_at
         FROM users u1
         JOIN users u2 ON u1.partner_id = u2.id AND u2.partner_id = u1.id
         WHERE u1.id < u2.id
         ORDER BY u1.partner_linked_at DESC`
    );
    return rows.map(row => ({
        user1: { id: Number(row.u1_id), username: row.u1_username },
        user2: { id: Number(row.u2_id), username: row.u2_username },
        linkedAt: row.partner_linked_at ? row.partner_linked_at.toISOString() : null
    }));
}

// ── PayPal Order Queries ─────────────────────────────────────────────

function dbRowToPaypalOrder(row) {
    if (!row) return null;
    return {
        orderId:     row.order_id,
        amount:      parseFloat(row.amount),
        currency:    row.currency,
        status:      row.status,
        inviteCode:  row.invite_code,
        userId:      row.user_id != null ? Number(row.user_id) : null,
        createdAt:   row.created_at ? row.created_at.toISOString() : null,
        confirmedAt: row.confirmed_at ? row.confirmed_at.toISOString() : null
    };
}

async function createPaypalOrder({ orderId, amount, currency, status, userId }) {
    const { rows } = await pool.query(
        `INSERT INTO paypal_orders (order_id, amount, currency, status, user_id)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [orderId, amount, currency || 'BRL', status, userId || null]
    );
    return dbRowToPaypalOrder(rows[0]);
}

async function findPaypalOrder(orderId) {
    const { rows } = await pool.query(
        'SELECT * FROM paypal_orders WHERE order_id = $1',
        [orderId]
    );
    return dbRowToPaypalOrder(rows[0]);
}

async function completePaypalOrder(orderId, inviteCode) {
    const { rows } = await pool.query(
        `UPDATE paypal_orders SET status = 'COMPLETED', invite_code = $1, confirmed_at = NOW()
         WHERE order_id = $2 AND invite_code IS NULL RETURNING *`,
        [inviteCode, orderId]
    );
    return dbRowToPaypalOrder(rows[0]);
}

async function updatePaypalOrderStatus(orderId, status) {
    await pool.query(
        'UPDATE paypal_orders SET status = $1 WHERE order_id = $2',
        [status, orderId]
    );
}

async function cleanupExpiredPaypalOrders(maxAgeMs) {
    await pool.query(
        `DELETE FROM paypal_orders
         WHERE status != 'COMPLETED'
           AND created_at < NOW() - ($1::bigint * INTERVAL '1 millisecond')`,
        [maxAgeMs]
    );
}

// ── User Categories (issue #70) ──────────────────────────────────────

// The 17 default categories — slug + color match the historical hardcoded
// frontend constants. Labels intentionally stay equal to the slug; the
// frontend translates default rows via the `cat.<slug>` i18n keys instead
// of trusting the DB label, so renames of defaults are blocked server-side
// to keep that contract stable.
const DEFAULT_CATEGORIES = [
    { slug: 'food',          color: '#fbbf24' },
    { slug: 'groceries',     color: '#22c55e' },
    { slug: 'transport',     color: '#3b82f6' },
    { slug: 'travel',        color: '#06b6d4' },
    { slug: 'entertainment', color: '#a855f7' },
    { slug: 'utilities',     color: '#6366f1' },
    { slug: 'healthcare',    color: '#ef4444' },
    { slug: 'education',     color: '#0ea5e9' },
    { slug: 'shopping',      color: '#ec4899' },
    { slug: 'subscription',  color: '#8b5cf6' },
    { slug: 'housing',       color: '#f97316' },
    { slug: 'salary',        color: '#10b981' },
    { slug: 'freelance',     color: '#14b8a6' },
    { slug: 'investment',    color: '#84cc16' },
    { slug: 'transfer',      color: '#64748b' },
    { slug: 'wedding',       color: '#f472b6' },
    { slug: 'other',         color: '#94a3b8' },
];

const DEFAULT_CATEGORY_SLUGS = new Set(DEFAULT_CATEGORIES.map(c => c.slug));

// Maximum number of category rows allowed per user. Enforced across
// every code path that can create a row (POST /api/categories, AI
// editEntry auto-create, partner import, restore-defaults). Defaults
// are included in the count.
const MAX_CATEGORIES_PER_USER = 100;

async function countUserCategories(userId) {
    const { rows } = await pool.query(
        'SELECT COUNT(*)::int AS n FROM user_categories WHERE user_id = $1',
        [userId]
    );
    return rows[0].n;
}

function dbRowToUserCategory(row) {
    if (!row) return null;
    return {
        id:                Number(row.id),
        userId:            Number(row.user_id),
        slug:              row.slug,
        label:             row.label,
        color:             row.color,
        isDefault:         !!row.is_default,
        sortOrder:         row.sort_order != null ? Number(row.sort_order) : 0,
        importedFromUserId: row.imported_from_user_id != null ? Number(row.imported_from_user_id) : null,
    };
}

async function getUserCategories(userId) {
    const { rows } = await pool.query(
        `SELECT * FROM user_categories WHERE user_id = $1
         ORDER BY sort_order ASC, slug ASC`,
        [userId]
    );
    return rows.map(dbRowToUserCategory);
}

async function getUserCategorySlugs(userId) {
    const { rows } = await pool.query(
        `SELECT slug FROM user_categories WHERE user_id = $1`,
        [userId]
    );
    return rows.map(r => r.slug);
}

// Bulk insert defaults; ON CONFLICT DO NOTHING is safe for self-heal calls.
async function seedDefaultCategoriesForUser(userId) {
    const values = [];
    const params = [userId];
    let i = 2;
    for (let idx = 0; idx < DEFAULT_CATEGORIES.length; idx++) {
        const c = DEFAULT_CATEGORIES[idx];
        values.push(`($1, $${i++}, $${i++}, $${i++}, TRUE, $${i++})`);
        params.push(c.slug, c.slug, c.color, idx);
    }
    await pool.query(
        `INSERT INTO user_categories (user_id, slug, label, color, is_default, sort_order)
         VALUES ${values.join(', ')}
         ON CONFLICT (user_id, slug) DO NOTHING`,
        params
    );
}

async function addUserCategory(userId, { slug, label, color, sortOrder }) {
    const { rows } = await pool.query(
        `INSERT INTO user_categories (user_id, slug, label, color, is_default, sort_order)
         VALUES ($1, $2, $3, $4, FALSE, $5)
         RETURNING *`,
        [userId, slug, label, color, sortOrder != null ? sortOrder : 999]
    );
    return dbRowToUserCategory(rows[0]);
}

// Sentinel error thrown by addUserCategoryAtomicWithCap when the user is
// at or over MAX_CATEGORIES_PER_USER. Callers (POST /api/categories,
// AI editEntry auto-create) recognize this code to surface a 409 / break
// out of their loop without leaking transactional details to the user.
const CATEGORY_CAP_ERROR_CODE = 'CATEGORY_CAP_EXCEEDED';

// Atomic add: takes a per-user advisory lock for the duration of the
// transaction so concurrent POSTs / AI calls cannot both see headroom
// and both insert (TOCTOU). The advisory lock is keyed on userId, so
// it serializes only category writes for that single user — partner
// writes against a different userId do not contend.
async function addUserCategoryAtomicWithCap(userId, { slug, label, color, sortOrder }) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [userId]);
        const { rows: countRows } = await client.query(
            'SELECT COUNT(*)::int AS n FROM user_categories WHERE user_id = $1',
            [userId]
        );
        if (countRows[0].n >= MAX_CATEGORIES_PER_USER) {
            const e = new Error(`User ${userId} is at the per-user category cap (${MAX_CATEGORIES_PER_USER}).`);
            e.code = CATEGORY_CAP_ERROR_CODE;
            throw e;
        }
        const { rows } = await client.query(
            `INSERT INTO user_categories (user_id, slug, label, color, is_default, sort_order)
             VALUES ($1, $2, $3, $4, FALSE, $5)
             RETURNING *`,
            [userId, slug, label, color, sortOrder != null ? sortOrder : 999]
        );
        await client.query('COMMIT');
        return dbRowToUserCategory(rows[0]);
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
        throw e;
    } finally {
        client.release();
    }
}

// PATCH — defaults can only have color/sort_order updated; label is locked
// because the FE translates default labels via i18n keys.
async function updateUserCategory(userId, slug, { label, color, sortOrder }) {
    const { rows: existingRows } = await pool.query(
        `SELECT * FROM user_categories WHERE user_id = $1 AND slug = $2`,
        [userId, slug]
    );
    if (existingRows.length === 0) return null;
    const existing = dbRowToUserCategory(existingRows[0]);
    const newLabel = (existing.isDefault || label == null) ? existing.label : label;
    const newColor = color != null ? color : existing.color;
    const newSort  = sortOrder != null ? sortOrder : existing.sortOrder;
    const { rows } = await pool.query(
        `UPDATE user_categories
         SET label = $3, color = $4, sort_order = $5
         WHERE user_id = $1 AND slug = $2
         RETURNING *`,
        [userId, slug, newLabel, newColor, newSort]
    );
    return dbRowToUserCategory(rows[0]);
}

// Hard delete — referencing entries are NOT modified (orphan render).
async function deleteUserCategory(userId, slug) {
    const { rowCount } = await pool.query(
        `DELETE FROM user_categories WHERE user_id = $1 AND slug = $2`,
        [userId, slug]
    );
    return rowCount > 0;
}

// Upsert the 17 default slugs to their canonical state — restoring
// is_default=TRUE, the canonical color, label=slug, and the original
// sort_order — even if a row for that slug already exists as a
// non-default (e.g. partner import or AI auto-create predating the
// default-slug guards). Truly custom (non-default) slugs are untouched.
//
// Cap-aware: the upsert only ever *creates* rows for default slugs the
// user is missing (a deleted default), so its row-count delta equals the
// number of missing defaults. We compute headroom under the same per-user
// advisory lock used by the other creation paths and reject with a typed
// CATEGORY_CAP_ERROR_CODE when restoring would exceed the cap. Defaults
// already present (which is the steady-state for most users) are pure
// updates and never blocked.
async function resetUserCategoriesToDefaults(userId) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [userId]);
        const { rows: presentRows } = await client.query(
            `SELECT slug FROM user_categories WHERE user_id = $1 AND slug = ANY($2::text[])`,
            [userId, DEFAULT_CATEGORIES.map(c => c.slug)]
        );
        const present = new Set(presentRows.map(r => r.slug));
        const missingCount = DEFAULT_CATEGORIES.length - present.size;
        if (missingCount > 0) {
            const { rows: countRows } = await client.query(
                'SELECT COUNT(*)::int AS n FROM user_categories WHERE user_id = $1',
                [userId]
            );
            const currentCount = countRows[0].n;
            // Keep an unclamped raw value so callers can compute the true
            // required-delete count even for grandfathered users where
            // currentCount > MAX_CATEGORIES_PER_USER (rawHeadroom < 0).
            const rawHeadroom = MAX_CATEGORIES_PER_USER - currentCount;
            const headroom = Math.max(0, rawHeadroom);
            if (missingCount > headroom) {
                const requiredDeletes = missingCount - rawHeadroom;
                const e = new Error(`User ${userId} cannot restore ${missingCount} default(s); delete at least ${requiredDeletes} category(ies) to fit under the ${MAX_CATEGORIES_PER_USER}-category cap.`);
                e.code = CATEGORY_CAP_ERROR_CODE;
                e.missingCount = missingCount;
                e.headroom = headroom;
                e.currentCount = currentCount;
                e.max = MAX_CATEGORIES_PER_USER;
                e.requiredDeletes = requiredDeletes;
                throw e;
            }
        }
        const values = [];
        const params = [userId];
        let i = 2;
        for (let idx = 0; idx < DEFAULT_CATEGORIES.length; idx++) {
            const c = DEFAULT_CATEGORIES[idx];
            values.push(`($1, $${i++}, $${i++}, $${i++}, TRUE, $${i++})`);
            params.push(c.slug, c.slug, c.color, idx);
        }
        await client.query(
            `INSERT INTO user_categories (user_id, slug, label, color, is_default, sort_order)
             VALUES ${values.join(', ')}
             ON CONFLICT (user_id, slug) DO UPDATE SET
                 label = EXCLUDED.label,
                 color = EXCLUDED.color,
                 is_default = TRUE,
                 sort_order = EXCLUDED.sort_order,
                 imported_from_user_id = NULL`,
            params
        );
        await client.query('COMMIT');
        return getUserCategories(userId);
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
        throw e;
    } finally {
        client.release();
    }
}

// Find tags used in the partner's couple-flagged entries that the user
// doesn't already have, then bulk-insert them with the partner's color.
// Returns the count of newly imported categories.
async function ensurePartnerCategories(userId, partnerId, month) {
    if (!partnerId) return 0;
    // The default-category self-heal in GET /api/categories only runs when
    // the user has zero rows. If we imported partner tags here first, we'd
    // permanently block that seed. Run the seed first so the user always
    // ends up with the defaults *plus* the partner imports.
    const { rows: existing } = await pool.query(
        'SELECT 1 FROM user_categories WHERE user_id = $1 LIMIT 1',
        [userId]
    );
    if (existing.length === 0) {
        await seedDefaultCategoriesForUser(userId);
    }
    // When the caller is fetching a specific month, only scan that month's
    // partner entries — keeps page-level fetches cheap. Categories from
    // other months will be imported when the user navigates to them.
    const monthClause = month ? 'AND month = $3' : '';
    const params = month ? [userId, partnerId, month] : [userId, partnerId];
    const { rows } = await pool.query(
        `WITH partner_tags AS (
            SELECT DISTINCT UNNEST(tags) AS slug
            FROM entries
            WHERE user_id = $2 AND is_couple_expense = TRUE ${monthClause}
        )
        SELECT pt.slug, pc.label, pc.color
        FROM partner_tags pt
        LEFT JOIN user_categories pc
          ON pc.user_id = $2 AND pc.slug = pt.slug
        WHERE pt.slug IS NOT NULL
          AND pt.slug <> ''
          AND NOT EXISTS (
            SELECT 1 FROM user_categories uc
            WHERE uc.user_id = $1 AND uc.slug = pt.slug
          )`,
        params
    );
    if (rows.length === 0) return 0;
    return _insertImportedPartnerRows(userId, partnerId, rows);
}

// Shared insert step for partner-import helpers. Filters out default
// slugs (those must always remain is_default=TRUE rows so label
// translation/locking and reset-defaults stay consistent — the user
// already has the defaults seeded by the caller) and returns the
// number of rows actually inserted.
async function _insertImportedPartnerRows(userId, partnerId, rows) {
    const candidates = rows.filter(r => !DEFAULT_CATEGORY_SLUGS.has(r.slug));
    if (candidates.length === 0) return 0;
    const slugs = candidates.map(r => r.slug);
    const labels = candidates.map(r => r.label || r.slug);
    const colors = candidates.map(r => r.color || '#94a3b8');
    // Wrap count + insert in a transaction with a per-user advisory lock
    // so concurrent POST /api/categories / AI auto-create / partner
    // imports cannot collectively push the user past MAX_CATEGORIES_PER_USER.
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [userId]);
        const { rows: countRows } = await client.query(
            'SELECT COUNT(*)::int AS n FROM user_categories WHERE user_id = $1',
            [userId]
        );
        const headroom = Math.max(0, MAX_CATEGORIES_PER_USER - countRows[0].n);
        if (headroom === 0) {
            await client.query('ROLLBACK');
            console.warn(`partner sync truncated for user ${userId}: ${slugs.length} tag(s) skipped to stay under ${MAX_CATEGORIES_PER_USER}-category cap`);
            return 0;
        }
        // Single-statement: re-filter against current DB state (concurrent
        // writers may have inserted some candidate slugs since the caller
        // computed `rows` outside the lock), deterministic ORDER BY slug,
        // LIMIT to headroom, then INSERT. Lets Postgres do the sort and
        // truncation instead of materializing/sorting the full candidate
        // list in JS — important when a partner has a runaway tag set.
        const { rows: insertedRows } = await client.query(
            `WITH cand AS (
                SELECT slug, label, color
                FROM unnest($3::text[], $4::text[], $5::text[])
                  AS t(slug, label, color)
            ),
            eligible AS (
                SELECT c.slug, c.label, c.color
                FROM cand c
                WHERE NOT EXISTS (
                    SELECT 1 FROM user_categories uc
                    WHERE uc.user_id = $1 AND uc.slug = c.slug
                )
                ORDER BY c.slug
                LIMIT $6
            )
            INSERT INTO user_categories
                (user_id, slug, label, color, is_default, sort_order, imported_from_user_id)
            SELECT $1, slug, label, color, FALSE, 998, $2 FROM eligible
            ON CONFLICT (user_id, slug) DO NOTHING
            RETURNING slug`,
            [userId, partnerId, slugs, labels, colors, headroom]
        );
        const inserted = insertedRows.length;
        if (inserted < slugs.length) {
            // Skipped = candidates already present (race winners) + truncated
            // by headroom. We log the gross skip for visibility; the precise
            // breakdown isn't needed for operational debugging.
            console.warn(`partner sync for user ${userId}: ${inserted} inserted, ${slugs.length - inserted} skipped (cap=${MAX_CATEGORIES_PER_USER}, headroom=${headroom})`);
        }
        await client.query('COMMIT');
        return inserted;
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
        throw e;
    } finally {
        client.release();
    }
}
async function importPartnerCategoriesFromTags(userId, partnerId, slugs) {
    if (!partnerId || !Array.isArray(slugs) || slugs.length === 0) return 0;
    const cleaned = [...new Set(
        slugs.filter(s => typeof s === 'string' && s.trim() !== '').map(s => s.trim())
    )];
    if (cleaned.length === 0) return 0;
    const { rows: existing } = await pool.query(
        'SELECT 1 FROM user_categories WHERE user_id = $1 LIMIT 1',
        [userId]
    );
    if (existing.length === 0) {
        await seedDefaultCategoriesForUser(userId);
    }
    const { rows } = await pool.query(
        `WITH partner_tags AS (
            SELECT UNNEST($3::text[]) AS slug
        )
        SELECT pt.slug, pc.label, pc.color
        FROM partner_tags pt
        LEFT JOIN user_categories pc
          ON pc.user_id = $2 AND pc.slug = pt.slug
        WHERE NOT EXISTS (
            SELECT 1 FROM user_categories uc
            WHERE uc.user_id = $1 AND uc.slug = pt.slug
          )`,
        [userId, partnerId, cleaned]
    );
    if (rows.length === 0) return 0;
    return _insertImportedPartnerRows(userId, partnerId, rows);
}

// ===== User Budgets (issue #93) =====
//
// Budgets are scoped per-user. category_slug = NULL is the "overall"
// monthly budget; otherwise it's a target for a single category. We
// constrain period to 'monthly' on writes — the column exists for
// future weekly/yearly support but the API only accepts monthly.

const BUDGET_PERIODS = new Set(['monthly']);

function dbRowToBudget(row) {
    return {
        id: Number(row.id),
        userId: Number(row.user_id),
        categorySlug: row.category_slug, // null means "overall"
        amount: row.amount == null ? 0 : parseFloat(row.amount),
        period: row.period,
        currency: row.currency,
        createdAt: row.created_at ? row.created_at.toISOString() : null,
        updatedAt: row.updated_at ? row.updated_at.toISOString() : null
    };
}

async function getUserBudgets(userId) {
    // Constrain reads to monthly so the response shape matches the
    // hard-coded write/delete paths even if non-monthly rows are ever
    // added by a future migration.
    const { rows } = await pool.query(
        `SELECT * FROM user_budgets
         WHERE user_id = $1 AND period = 'monthly'
         ORDER BY category_slug NULLS FIRST`,
        [userId]
    );
    return rows.map(dbRowToBudget);
}

// Upsert into the user's monthly slot for the given category (or null for
// the overall budget). Conflict target uses (COALESCE(...)) — the parens
// are required for ON CONFLICT to match the COALESCE-keyed unique index
// in the migration when the conflict element is an expression.
async function upsertUserBudget(userId, categorySlug, amount) {
    const slug = categorySlug == null ? null : String(categorySlug);
    const amt = Number(amount);
    const { rows } = await pool.query(
        `INSERT INTO user_budgets (user_id, category_slug, amount, period, currency)
         VALUES ($1, $2, $3, 'monthly', 'USD')
         ON CONFLICT (user_id, (COALESCE(category_slug, '')), period)
         DO UPDATE SET amount = EXCLUDED.amount, updated_at = NOW()
         RETURNING *`,
        [userId, slug, amt]
    );
    return dbRowToBudget(rows[0]);
}

async function deleteUserBudget(userId, categorySlug) {
    const slug = categorySlug == null ? null : String(categorySlug);
    // Use COALESCE to match NULL → '' so the overall budget can be deleted
    // by passing categorySlug = null.
    const { rowCount } = await pool.query(
        `DELETE FROM user_budgets
         WHERE user_id = $1 AND COALESCE(category_slug, '') = COALESCE($2, '') AND period = 'monthly'`,
        [userId, slug]
    );
    return rowCount > 0;
}

async function deleteSessionsByUserId(userId) {
    // Revoke all server-side sessions for a user — e.g. after a password
    // reset — so a stolen or still-active session cookie stops working.
    // connect-pg-simple stores the logged-in user under sess->'user', with
    // the id as a JSON value, so compare it as text.
    const { rowCount } = await pool.query(
        `DELETE FROM "session" WHERE sess->'user'->>'id' = $1`,
        [String(userId)]
    );
    return rowCount;
}

module.exports = {
    // Users
    findUserByUsername,
    findUserById,
    getAllUsers,
    getEntriesCountByUser,
    createUser,
    updateUser,
    deleteUser,
    linkCouple,
    unlinkCouple,
    getActiveAdminCount,
    getAdminCount,
    registerWithInviteCode,
    deleteSessionsByUserId,

    // Entries
    getEntriesByUser,
    getCoupleEntries,
    getPartnerCoupleEntries,
    getIndividualEntries,
    getMyShareEntries,
    getCoverageAggregates,
    getEntriesForExport,
    getEntryByIdAndUser,
    findDuplicateEntry,
    findBulkDuplicateEntries,
    createEntry,
    updateEntry,
    deleteEntry,
    // Couples
    getCouples,

    // Invite Codes
    findInviteCode,
    createInviteCode,
    createInviteCodeIfNotExists,
    consumeInviteCode,
    rollbackInviteCode,
    deleteInviteCode,
    getAllInviteCodes,

    // PayPal Orders
    createPaypalOrder,
    findPaypalOrder,
    completePaypalOrder,
    updatePaypalOrderStatus,
    cleanupExpiredPaypalOrders,

    // User Categories (issue #70)
    DEFAULT_CATEGORIES,
    DEFAULT_CATEGORY_SLUGS,
    MAX_CATEGORIES_PER_USER,
    CATEGORY_CAP_ERROR_CODE,
    countUserCategories,
    getUserCategories,
    getUserCategorySlugs,
    seedDefaultCategoriesForUser,
    addUserCategory,
    addUserCategoryAtomicWithCap,
    updateUserCategory,
    deleteUserCategory,
    resetUserCategoriesToDefaults,
    ensurePartnerCategories,
    importPartnerCategoriesFromTags,

    // User Budgets (issue #93)
    BUDGET_PERIODS,
    getUserBudgets,
    upsertUserBudget,
    deleteUserBudget,
};
