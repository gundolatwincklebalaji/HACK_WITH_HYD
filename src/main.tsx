import {StrictMode, useEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';

type DashboardMetrics = {
  total_invoices: number;
  pending_invoices: number;
  high_risk_invoices: number;
  vendors_monitored: number;
  potential_financial_exposure: number;
};

type DashboardSummary = {
  data_available?: boolean;
  message?: string;
  metrics?: DashboardMetrics;
};

const pageStyle = {
  minHeight: '100vh',
  padding: '48px 24px',
  background: '#f8fafc',
  color: '#0f172a',
  fontFamily: 'Manrope, sans-serif',
} as const;

function Dashboard() {
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function loadSummary(signal?: AbortSignal) {
    setError(null);
    try {
      const response = await fetch('/api/dashboard/summary', {signal});
      if (!response.ok) {
        throw new Error(`Dashboard request failed (${response.status})`);
      }
      const result = (await response.json()) as DashboardSummary;
      setSummary(result);
    } catch (reason) {
      if (reason instanceof Error && reason.name === 'AbortError') return;
      setError(reason instanceof Error ? reason.message : 'Unable to load dashboard data.');
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void loadSummary(controller.signal);
    return () => controller.abort();
  }, []);

  const metrics = summary?.metrics;
  const cards = metrics
    ? [
        ['Invoices', metrics.total_invoices.toLocaleString()],
        ['Pending review', metrics.pending_invoices.toLocaleString()],
        ['High risk', metrics.high_risk_invoices.toLocaleString()],
        ['Vendors monitored', metrics.vendors_monitored.toLocaleString()],
        [
          'Potential exposure',
          new Intl.NumberFormat('en-IN', {
            style: 'currency',
            currency: 'INR',
            maximumFractionDigits: 0,
          }).format(metrics.potential_financial_exposure),
        ],
      ]
    : [];

  return (
    <main style={pageStyle}>
      <div style={{maxWidth: 1080, margin: '0 auto'}}>
        <p style={{margin: 0, color: '#0f766e', fontWeight: 700, letterSpacing: '0.08em'}}>
          HINDSIGHT AP
        </p>
        <h1 style={{margin: '12px 0 8px', fontSize: 'clamp(2rem, 5vw, 3rem)'}}>
          Accounts payable intelligence
        </h1>
        <p style={{margin: 0, color: '#475569'}}>
          Invoice risk, review status, and financial exposure at a glance.
        </p>

        {error ? (
          <section role="alert" style={{marginTop: 32, color: '#b91c1c'}}>
            <p>{error}</p>
            <button type="button" onClick={() => void loadSummary()}>
              Retry
            </button>
          </section>
        ) : summary && summary.data_available === false ? (
          <section
            role="status"
            style={{
              marginTop: 32,
              padding: 20,
              border: '1px solid #f59e0b',
              borderRadius: 12,
              background: '#fffbeb',
              color: '#92400e',
            }}
          >
            <h2 style={{margin: '0 0 8px', fontSize: 18}}>Invoice data is not connected</h2>
            <p style={{margin: 0}}>
              {summary.message ??
                'The dashboard is online, but it cannot load metrics until a backend data source is configured.'}
            </p>
          </section>
        ) : metrics ? (
          <section
            aria-label="Dashboard summary"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
              gap: 16,
              marginTop: 32,
            }}
          >
            {cards.map(([label, value]) => (
              <article
                key={label}
                style={{
                  padding: 24,
                  border: '1px solid #e2e8f0',
                  borderRadius: 12,
                  background: '#fff',
                }}
              >
                <h2 style={{margin: 0, color: '#475569', fontSize: 14, fontWeight: 600}}>
                  {label}
                </h2>
                <p style={{margin: '12px 0 0', fontSize: 28, fontWeight: 700}}>{value}</p>
              </article>
            ))}
          </section>
        ) : (
          <p role="status" style={{marginTop: 32}}>
            Loading dashboard…
          </p>
        )}
      </div>
    </main>
  );
}

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing root element');
}

createRoot(root).render(
  <StrictMode>
    <Dashboard />
  </StrictMode>,
);
