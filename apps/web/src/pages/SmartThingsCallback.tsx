import { useState } from 'react';
import { useLocation } from 'react-router';
import { Panel } from '../components/Cards.js';
import { PageHeader } from '../components/PageHeader.js';

const COMMAND = "docker compose exec collector node dist/tools/smartthings-token.js '<address>'";

/**
 * Where SmartThings sends the browser after "Allow" (docs/12-washing-machine.md §2). The page
 * doesn't use the code: it shows the address to copy into the sign-in command on the Pi.
 */
export function SmartThingsCallbackPage() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const error = params.get('error');
  const hasCode = params.has('code');
  const address = window.location.href;
  const [copied, setCopied] = useState(false);

  const copy = () => {
    navigator.clipboard.writeText(address).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };

  return (
    <div className="page">
      <PageHeader title="SmartThings sign-in" subtitle="Washing machine" />
      <div className="row">
        <Panel id="st-callback-h" title="Almost done" flex="1 1 100%">
          {error ? (
            <p>
              SmartThings didn't sign in: {params.get('error_description') ?? error}. Run the
              sign-in tool with <code>--link</code> again.
            </p>
          ) : hasCode ? (
            <div className="st-callback">
              <p>
                Copy this whole address and paste it into the command on the Pi within a few minutes
                (the code works once):
              </p>
              <textarea
                className="st-callback-address"
                readOnly
                rows={4}
                value={address}
                aria-label="Address to copy"
                onFocus={(e) => e.currentTarget.select()}
              />
              <div>
                <button type="button" className="pill pill--primary" onClick={copy}>
                  {copied ? 'Copied' : 'Copy address'}
                </button>
              </div>
              <p className="note">
                On the Pi: <code>{COMMAND}</code>
              </p>
            </div>
          ) : (
            <p>This page is for the SmartThings sign-in (docs/12). There's nothing to do here.</p>
          )}
        </Panel>
      </div>
    </div>
  );
}
