import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import LiveMapComponent from '../../components/LiveMapComponent';
import { subscribeToIncidents } from '../../services/supabase';
import { Incident } from '../../types';

// ---------------------------------------------------------------------------
// LiveMap Dashboard Page
// ---------------------------------------------------------------------------

const LiveMap = () => {
  const location = useLocation();
  const focusIncidentId: string | undefined = location.state?.focusIncidentId;

  const [incidents, setIncidents] = useState<Incident[]>([]);

  // Subscribe to real-time incident updates
  useEffect(() => {
    const unsubscribe = subscribeToIncidents(setIncidents);
    return () => unsubscribe();
  }, []);

  // Derive per-status counts
  const activeCount    = incidents.filter(i => i.status === 'active').length;
  const respondingCount = incidents.filter(i => i.status === 'responding').length;
  const resolvedCount  = incidents.filter(i => i.status === 'resolved').length;

  return (
    <div className="livemap-page">
      {/* ------------------------------------------------------------------ */}
      {/* Header                                                               */}
      {/* ------------------------------------------------------------------ */}
      <header className="livemap-header">
        <div className="livemap-header__title-group">
          <h1 className="livemap-header__title">
            <span className="livemap-header__icon" aria-hidden="true">🗺️</span>
            Live Incident Map
          </h1>
          <p className="livemap-header__subtitle">
            Real-time fire incident tracking across Valencia City
          </p>
        </div>

        {/* Status count badges */}
        <div className="livemap-header__badges">
          <span className="livemap-badge livemap-badge--active">
            <span className="livemap-badge__dot" />
            <span className="livemap-badge__count">{activeCount}</span>
            Active
          </span>

          <span className="livemap-badge livemap-badge--responding">
            <span className="livemap-badge__dot" />
            <span className="livemap-badge__count">{respondingCount}</span>
            Responding
          </span>

          <span className="livemap-badge livemap-badge--resolved">
            <span className="livemap-badge__dot" />
            <span className="livemap-badge__count">{resolvedCount}</span>
            Resolved
          </span>
        </div>
      </header>

      {/* ------------------------------------------------------------------ */}
      {/* Map container                                                        */}
      {/* ------------------------------------------------------------------ */}
      <div className="livemap-map-container">
        <LiveMapComponent
          incidents={incidents}
          focusIncidentId={focusIncidentId}
        />
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Inline styles — scoped to this page                                 */}
      {/* ------------------------------------------------------------------ */}
      <style>{`
        /* ---- Page layout ---- */
        .livemap-page {
          display: flex;
          flex-direction: column;
          height: 100%;
          min-height: 100vh;
          background: #0b0f1a;
          color: #e2e8f0;
          font-family: 'Inter', 'Segoe UI', sans-serif;
          overflow: hidden;
        }

        /* ---- Header ---- */
        .livemap-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 1rem;
          padding: 1.25rem 1.75rem;
          background: rgba(11, 15, 26, 0.95);
          border-bottom: 1px solid rgba(99, 179, 237, 0.18);
          backdrop-filter: blur(12px);
          z-index: 10;
          flex-shrink: 0;
        }

        .livemap-header__title-group {
          display: flex;
          flex-direction: column;
          gap: 0.2rem;
        }

        .livemap-header__title {
          margin: 0;
          font-size: 1.4rem;
          font-weight: 700;
          letter-spacing: -0.02em;
          display: flex;
          align-items: center;
          gap: 0.5rem;
          color: #f0f4ff;
        }

        .livemap-header__icon {
          font-size: 1.2rem;
        }

        .livemap-header__subtitle {
          margin: 0;
          font-size: 0.82rem;
          color: #718096;
          letter-spacing: 0.01em;
        }

        /* ---- Badges ---- */
        .livemap-header__badges {
          display: flex;
          align-items: center;
          gap: 0.65rem;
          flex-wrap: wrap;
        }

        .livemap-badge {
          display: inline-flex;
          align-items: center;
          gap: 0.45rem;
          padding: 0.35rem 0.85rem;
          border-radius: 9999px;
          font-size: 0.8rem;
          font-weight: 600;
          letter-spacing: 0.02em;
          border: 1px solid transparent;
          transition: transform 0.15s ease;
        }

        .livemap-badge:hover { transform: translateY(-1px); }

        .livemap-badge__dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          flex-shrink: 0;
          animation: pulse-dot 1.8s ease-in-out infinite;
        }

        .livemap-badge__count {
          font-size: 1rem;
          font-weight: 800;
        }

        /* Active — red */
        .livemap-badge--active {
          background: rgba(254, 84, 84, 0.12);
          border-color: rgba(254, 84, 84, 0.35);
          color: #ff6b6b;
        }
        .livemap-badge--active .livemap-badge__dot {
          background: #ff4444;
          box-shadow: 0 0 6px #ff4444;
        }

        /* Responding — amber */
        .livemap-badge--responding {
          background: rgba(251, 191, 36, 0.12);
          border-color: rgba(251, 191, 36, 0.35);
          color: #fbbf24;
        }
        .livemap-badge--responding .livemap-badge__dot {
          background: #f59e0b;
          box-shadow: 0 0 6px #f59e0b;
          animation-delay: 0.4s;
        }

        /* Resolved — green */
        .livemap-badge--resolved {
          background: rgba(52, 211, 153, 0.1);
          border-color: rgba(52, 211, 153, 0.3);
          color: #34d399;
        }
        .livemap-badge--resolved .livemap-badge__dot {
          background: #10b981;
          box-shadow: 0 0 6px #10b981;
          animation: none;        /* resolved = stable, no pulse */
        }

        /* ---- Map container ---- */
        .livemap-map-container {
          flex: 1;
          position: relative;
          overflow: hidden;
        }

        /* ---- Pulse animation ---- */
        @keyframes pulse-dot {
          0%, 100% { opacity: 1;   transform: scale(1);    }
          50%       { opacity: 0.5; transform: scale(1.35); }
        }
      `}</style>
    </div>
  );
};

export default LiveMap;
