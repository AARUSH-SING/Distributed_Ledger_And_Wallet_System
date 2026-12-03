import type pg from 'pg';
import { config } from './config.js';

const SCHEMA = `
Table "accounts":
- id (uuid, primary key)
- tenant_id (uuid)
- owner_type (text: 'user', 'merchant', 'system', 'external')
- owner_id (text)
- account_type (text: 'user_wallet', 'merchant_wallet', 'treasury', 'fees', 'reserves', 'settlement', 'external_clearing', 'suspense', 'rewards', 'escrow')
- currency (char(3))
- status (text: 'active', 'frozen', 'closed')

Table "transactions":
- id (uuid, primary key)
- tenant_id (uuid)
- type (text: 'transfer', 'card_auth', 'card_capture', 'refund', 'payout', 'fx_conversion', 'fee', 'hold_place', 'hold_release', 'hold_capture', 'reversal', 'deposit', 'withdrawal', 'settlement')
- status (text: 'pending', 'posted', 'reversed', 'failed')
- reference_id (text)
- idempotency_key (text)
- description (text)
- metadata (jsonb)
- actor (text)
- source_system (text)
- effective_at (timestamptz)
- created_at (timestamptz)

Table "entries":
- id (uuid, primary key)
- transaction_id (uuid, foreign key to transactions)
- account_id (uuid, foreign key to accounts)
- direction (text: 'debit', 'credit')
- amount_minor (bigint)
- currency (char(3))
- sequence_no (int)

Table "balance_snapshots":
- account_id (uuid, foreign key to accounts)
- posted_balance_minor (bigint)
- available_balance_minor (bigint)
- held_balance_minor (bigint)
- pending_balance_minor (bigint)
- version (bigint)
- updated_at (timestamptz)

Table "reconciliation_cases":
- id (uuid, primary key)
- tenant_id (uuid)
- source (text)
- severity (text: 'low', 'medium', 'high', 'critical')
- status (text: 'open', 'investigating', 'resolved', 'dismissed')
- case_type (text: 'missing', 'duplicate', 'delayed', 'amount_mismatch', 'unmatched', 'drift')
- expected_amount_minor (bigint)
- actual_amount_minor (bigint)
- currency (char(3))
- description (text)
- detected_at (timestamptz)
`;

export function validateReadOnlySql(rawSql: string): string {
  const sql = rawSql.trim().replace(/;+\s*$/, '');
  const normalizedSql = sql.toLowerCase();

  if (!normalizedSql.startsWith('select') && !normalizedSql.startsWith('with')) {
    throw new Error('Only SELECT queries are allowed.');
  }
  if (normalizedSql.includes(';')) {
    throw new Error('Multi-statement queries are forbidden.');
  }

  const forbiddenKeywords = [
    'insert',
    'update',
    'delete',
    'drop',
    'alter',
    'truncate',
    'grant',
    'revoke',
    'create',
    'replace',
    'copy',
    'execute',
    'call',
  ];
  for (const kw of forbiddenKeywords) {
    if (new RegExp(`\\b${kw}\\b`, 'i').test(normalizedSql)) {
      throw new Error(`Forbidden SQL keyword detected: ${kw}`);
    }
  }
  return sql;
}

export class AiService {
  constructor(private pool: pg.Pool) {}

  async query(tenantId: string, userQuery: string): Promise<{ sql?: string; answer: string; data?: any[] }> {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return this.fallbackQuery(tenantId, userQuery);
    }

    try {
      const sqlPrompt = `You are a Fintech Database Expert. Given the database schema:
${SCHEMA}

Convert the user's natural language request into a single PostgreSQL read-only SELECT query.
User request: "${userQuery}"

Guidelines:
1. ONLY return the SQL query inside a markdown code block starting with \`\`\`sql and ending with \`\`\`. Do not include any other explanation or text.
2. The query MUST be a SELECT query. Do NOT use INSERT, UPDATE, DELETE, ALTER, DROP, or other mutating keywords.
3. Keep the query simple and efficient. Use correct joins.
4. Hardcode tenant_id as '${tenantId}' in the query.
5. Account amounts are in minor units (e.g. multiply/divide by 100 for display, or return minor units as is).
`;

      const sqlText = await this.callGemini(apiKey, sqlPrompt);
      const sqlMatch = /```sql\s*([\s\S]*?)\s*```/.exec(sqlText) || /```\s*([\s\S]*?)\s*```/.exec(sqlText);
      const rawSql = sqlMatch ? sqlMatch[1].trim() : sqlText.trim();
      const sql = validateReadOnlySql(rawSql);

      // Execute SQL query
      const result = await this.pool.query(sql);

      // Generate Explanation
      const explainPrompt = `You are a financial operations assistant for FinLego OS.
The user asked: "${userQuery}"
The SQL query executed was:
\`\`\`sql
${sql}
\`\`\`
The database returned the following JSON result:
${JSON.stringify(result.rows.slice(0, 15))}

Explain these results to the user in a professional, concise way. Format currency amounts in human-readable terms (e.g., "$1,250.00" instead of "125000 minor units" when currency is USD). If the results are empty, state that no records match the query.`;

      const explanation = await this.callGemini(apiKey, explainPrompt);

      return {
        sql,
        answer: explanation,
        data: result.rows,
      };
    } catch (err) {
      console.error('AI Query failed:', err);
      const fallback = await this.fallbackQuery(tenantId, userQuery);
      return {
        ...fallback,
        answer: `An error occurred while processing the query using AI: ${err instanceof Error ? err.message : 'Unknown error'}. Falling back to manual rule-based match.\n\n${fallback.answer}`,
      };
    }
  }

  async draftExceptionSummary(tenantId: string, caseId: string): Promise<string> {
    const apiKey = process.env.GEMINI_API_KEY;
    
    // Fetch Case details
    const res = await this.pool.query(
      `SELECT * FROM reconciliation_cases WHERE id = $1 AND tenant_id = $2`,
      [caseId, tenantId]
    );
    if (res.rows.length === 0) {
      return 'Reconciliation case not found.';
    }
    const c = res.rows[0];

    if (!apiKey) {
      return `[API KEY NOT CONFIGURED] Exception Summary:
Case ID: ${c.id}
Source: ${c.source}
Type: ${c.case_type}
Severity: ${c.severity}
Description: ${c.description}
Expected Amount: ${c.expected_amount_minor ? c.expected_amount_minor / 100 : 'N/A'} ${c.currency || ''}
Actual Amount: ${c.actual_amount_minor ? c.actual_amount_minor / 100 : 'N/A'} ${c.currency || ''}

Action Required: Please review the discrepancy against bank statement ${c.source} reference ${c.external_ref || 'N/A'}.`;
    }

    try {
      const prompt = `You are a financial operations manager. Review the following reconciliation discrepancy:
${JSON.stringify(c, null, 2)}

Draft a professional, concise email/summary to be shared with the finance and ops teams. Detail what the discrepancy is, its severity, and suggested steps for manual matching or ledger correction (e.g. suspense clearing, posting a reversal, or contact provider). Keep it under 250 words.`;
      
      return await this.callGemini(apiKey, prompt);
    } catch (err) {
      return `Failed to draft exception summary with AI: ${err instanceof Error ? err.message : 'Unknown error'}`;
    }
  }

  private async callGemini(apiKey: string, prompt: string): Promise<string> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: prompt,
              },
            ],
          },
        ],
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Gemini API returned status ${response.status}: ${errText}`);
    }

    const json = await response.json() as any;
    return json.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }

  private async fallbackQuery(tenantId: string, userQuery: string): Promise<{ sql?: string; answer: string; data?: any[] }> {
    const q = userQuery.toLowerCase();
    
    // Fallback 1: Get Balance of Owner ID (e.g. "balance of alice" or "balance of user-1")
    const ownerMatch = q.match(/(?:balance|account|wallet)\s+(?:of|for)\s+([a-z0-9_-]+)/);
    if (q.includes('balance') && ownerMatch) {
      const ownerId = ownerMatch[1];
      const sql = `SELECT a.owner_id, a.account_type, bs.posted_balance_minor, bs.available_balance_minor, a.currency
FROM accounts a JOIN balance_snapshots bs ON bs.account_id = a.id
WHERE a.tenant_id = '${tenantId}' AND a.owner_id = $1`;
      const res = await this.pool.query(sql, [ownerId]);
      if (res.rows.length === 0) {
        return {
          sql,
          answer: `No accounts found for owner "${ownerId}".`,
          data: [],
        };
      }
      const lines = res.rows.map(r => `* **${r.account_type}**: Posted Balance of $${(r.posted_balance_minor / 100).toFixed(2)}, Available Balance of $${(r.available_balance_minor / 100).toFixed(2)} ${r.currency}`).join('\n');
      return {
        sql,
        answer: `Here are the balances for owner **${ownerId}**:\n${lines}`,
        data: res.rows,
      };
    }

    // Fallback 2: Total Fees Collected
    if (q.includes('fee')) {
      const sql = `SELECT COALESCE(SUM(bs.posted_balance_minor), 0) as total, a.currency 
FROM accounts a JOIN balance_snapshots bs ON bs.account_id = a.id 
WHERE a.tenant_id = '${tenantId}' AND a.account_type = 'fees' 
GROUP BY a.currency`;
      const res = await this.pool.query(sql);
      const lines = res.rows.length > 0 
        ? res.rows.map(r => `* Total Fees: **$${(r.total / 100).toFixed(2)} ${r.currency}**`).join('\n')
        : '* Total Fees: **$0.00 USD**';
      return {
        sql,
        answer: `Here is the total fees collected:\n${lines}`,
        data: res.rows,
      };
    }

    // Fallback 3: Reconciliation cases
    if (q.includes('case') || q.includes('reconciliation') || q.includes('recon')) {
      const sql = `SELECT id, source, severity, status, case_type, expected_amount_minor, currency, description 
FROM reconciliation_cases WHERE tenant_id = '${tenantId}' AND status = 'open'`;
      const res = await this.pool.query(sql);
      if (res.rows.length === 0) {
        return {
          sql,
          answer: 'All reconciliation cases are resolved! There are no open cases.',
          data: [],
        };
      }
      const lines = res.rows.map(r => `* **[${r.severity.toUpperCase()}]** ${r.case_type} anomaly from ${r.source}: ${r.description} ($${(r.expected_amount_minor / 100).toFixed(2)} ${r.currency})`).join('\n');
      return {
        sql,
        answer: `Found ${res.rows.length} open reconciliation cases:\n${lines}`,
        data: res.rows,
      };
    }

    // Generic fallback explanation
    return {
      answer: `I could not interpret your request locally: "${userQuery}".
Please configure the \`GEMINI_API_KEY\` environment variable to enable advanced natural language query parsing.
Standard query patterns supported locally:
- *"balance of user-1"*
- *"total fees collected"*
- *"list reconciliation cases"*`,
      data: [],
    };
  }
}
