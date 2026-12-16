'use client';
import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { authApi, ApiError } from '@/lib/api';
import { C } from '@/lib/tokens';

/**
 * Landing page for the "confirm your email" link. Confirming takes a click
 * here (a POST) rather than happening when the link is merely opened, so mail
 * scanners that pre-fetch links can't confirm an address on their own.
 */
function VerifyInner() {
  const token = useSearchParams().get('token') ?? '';
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'error'>('idle');
  const [error, setError] = useState('');

  async function confirm() {
    setState('busy');
    try {
      await authApi.verifyEmail(token);
      setState('done');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong — try again.');
      setState('error');
    }
  }

  const btn: React.CSSProperties = {
    fontFamily: 'inherit', fontSize: 14, fontWeight: 800, cursor: 'pointer', padding: '13px 26px', borderRadius: 999,
    border: 'none', background: C.rust, color: '#fff', textDecoration: 'none', display: 'inline-block',
  };

  return (
    <main style={{ minHeight: '100vh', background: C.bg, color: C.ink, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <div style={{ background: C.surface, border: `1px solid ${C.line}`, borderRadius: 18, padding: '34px 32px', maxWidth: 420, width: '100%', textAlign: 'center' }}>
        <h1 style={{ fontSize: 24, fontWeight: 800, letterSpacing: -0.5, margin: '0 0 10px' }}>
          {state === 'done' ? 'Email confirmed' : 'Confirm your email'}
        </h1>
        {state === 'done' ? (
          <>
            <p style={{ fontSize: 14.5, lineHeight: 1.6, color: C.muted65, margin: '0 0 22px' }}>Thanks — you&apos;re all set.</p>
            <Link href="/discover" style={btn}>Back to TastyEmber →</Link>
          </>
        ) : !token ? (
          <p style={{ fontSize: 14.5, lineHeight: 1.6, color: C.muted65, margin: 0 }}>This link is missing its code. Open the link from your confirmation email again.</p>
        ) : (
          <>
            <p style={{ fontSize: 14.5, lineHeight: 1.6, color: C.muted65, margin: '0 0 22px' }}>
              Confirm that this address belongs to you so TastyEmber can send your daily recipe and the recipes you share.
            </p>
            <button onClick={confirm} disabled={state === 'busy'} style={{ ...btn, opacity: state === 'busy' ? 0.6 : 1 }}>
              {state === 'busy' ? 'Confirming…' : 'Confirm my email'}
            </button>
            {state === 'error' && <p role="alert" style={{ fontSize: 13, color: '#b3261e', margin: '16px 0 0' }}>{error}</p>}
          </>
        )}
      </div>
    </main>
  );
}

export default function VerifyPage() {
  return (
    <Suspense fallback={null}>
      <VerifyInner />
    </Suspense>
  );
}
