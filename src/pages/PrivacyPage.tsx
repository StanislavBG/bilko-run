import { useDocumentTitle } from '../hooks/useDocumentTitle.js';
import { BILKO_CONTACT_EMAIL } from '../../shared/bilko-profile.js';

export function PrivacyPage() {
  useDocumentTitle('Privacy Policy — bilko.run');

  return (
    <section className="max-w-3xl mx-auto px-6 py-16 md:py-24">
      <h1 className="text-3xl font-extrabold text-warm-900 mb-2">Privacy Policy</h1>
      <p className="text-sm text-warm-400 mb-10">Last updated: December 24, 2026</p>

      <div className="prose-warm space-y-8 text-warm-700 text-sm leading-relaxed">
        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">1. What bilko.run Is</h2>
          <p>bilko.run is a collection of AI-powered tools for marketers, founders, and makers. Our flagship tool, PageRoast, analyzes landing pages and provides conversion feedback. The service is operated by Bilko Bibitkov as a solo venture.</p>
        </div>

        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">2. Data We Collect</h2>
          <p>We collect the minimum data needed to operate:</p>
          <ul className="list-disc pl-5 mt-2 space-y-1">
            <li><strong>Account data:</strong> Email address and name provided via Clerk (our authentication provider) when you sign in with Google or email.</li>
            <li><strong>Sign-in updates:</strong> If you sign in from a "sign in for updates" prompt (Session Manager, its Field Manual, Human For Hire), we record which page you came from and whether you ticked "Send me occasional updates" (off unless you tick it), with the time you ticked it. Email <strong>{BILKO_CONTACT_EMAIL}</strong> to turn it off.</li>
            <li><strong>Bookings:</strong> If you book time with Bilko, we store your email, the time you picked, and what you wrote about your project, and use them to confirm the booking and prepare for the call.</li>
            <li><strong>App data (Bilko-DB):</strong> Apps on bilko.run may store documents and images tied to your account in Bilko-DB, bilko.run's database for apps. If an app has a team, the team's members can read that team's documents and images. An image is visible to anyone who has its link. Location data is removed from JPEG and PNG photos when they are uploaded. You or the app can delete them.</li>
            <li><strong>Usage data:</strong> URLs you submit for analysis, scores generated, and credit balances.</li>
            <li><strong>Payment data:</strong> Processed by Stripe. We never see or store your card number. We store your email and Stripe customer ID for credit delivery.</li>
            <li><strong>Analytics:</strong> Page views, clicks, and funnel events (anonymized IP hash, tool used), tied together by two first-party cookies and a copy of the visitor ID in your browser's local storage. See Cookies and Local Storage below.</li>
          </ul>
        </div>

        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">3. Cookies and Local Storage</h2>
          <p>bilko.run sets two first-party analytics cookies on every page. Yes, cookies. No, not the ad-tech kind.</p>
          <ul className="list-disc pl-5 mt-2 space-y-1">
            <li><strong>bilko_vid</strong> — a random visitor ID. Lasts 1 year.</li>
            <li><strong>bilko_sid</strong> — a random session ID. Expires after 30 minutes idle.</li>
          </ul>
          <p className="mt-2">We also keep a copy of the visitor ID in your browser's local storage, under the same name, <strong>bilko_vid</strong>. Some apps on bilko.run read it from there.</p>
          <p className="mt-2">Their only job is first-party session analytics: stitching page views and clicks into sessions so the site's own admin dashboard can show where people land, where they go, and what they click. They are not shared with third parties and not used for ads.</p>
          <p className="mt-2">Recorded against those IDs: page paths, the labels of buttons and links you click, and in-app events. Click labels are scrubbed of email addresses before they are stored.</p>
          <p className="mt-2">To get a fresh visitor ID, close any open bilko.run tabs and clear your cookies. The next bilko.run page you open creates a new ID and replaces the local storage copy. An app tab left open can put the old ID back. To remove the copy as well, clear your cookies and site data together.</p>
        </div>

        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">4. How We Use Your Data</h2>
          <ul className="list-disc pl-5 space-y-1">
            <li>To provide the service (analyzing pages, managing credits).</li>
            <li>To process payments via Stripe.</li>
            <li>To display anonymized roast results on the "Wall of Shame" (domain and score only, no email or personal info).</li>
            <li>To prevent abuse (rate limiting via hashed IP).</li>
          </ul>
          <p className="mt-2">We do <strong>not</strong> sell, share, or rent your data to third parties for marketing.</p>
        </div>

        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">5. Page Content</h2>
          <p>When you submit a URL, we fetch the publicly accessible HTML of that page. We extract text content for AI analysis. <strong>We do not store your page content after analysis.</strong> Only the domain, score, grade, and roast line are retained.</p>
        </div>

        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">6. Third-Party Services</h2>
          <ul className="list-disc pl-5 space-y-1">
            <li><strong>Clerk</strong> — Authentication. Manages sign-in, sessions, and user data. <a href="https://clerk.com/privacy" className="text-fire-600 underline" target="_blank" rel="noopener noreferrer">Clerk Privacy Policy</a></li>
            <li><strong>Stripe</strong> — Payment processing. Handles all financial transactions. <a href="https://stripe.com/privacy" className="text-fire-600 underline" target="_blank" rel="noopener noreferrer">Stripe Privacy Policy</a></li>
            <li><strong>Google Gemini</strong> — AI analysis. Page content is sent to Google's Gemini API for scoring. <a href="https://policies.google.com/privacy" className="text-fire-600 underline" target="_blank" rel="noopener noreferrer">Google Privacy Policy</a></li>
            <li><strong>Gmail</strong> — Email. Booking confirmations and replies come from Bilko's Gmail account. <a href="https://policies.google.com/privacy" className="text-fire-600 underline" target="_blank" rel="noopener noreferrer">Google Privacy Policy</a></li>
            <li><strong>Render</strong> — Hosting. <a href="https://render.com/privacy" className="text-fire-600 underline" target="_blank" rel="noopener noreferrer">Render Privacy Policy</a></li>
          </ul>
        </div>

        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">7. Your Rights</h2>
          <p>You can:</p>
          <ul className="list-disc pl-5 mt-1 space-y-1">
            <li>Request a copy of your data.</li>
            <li>Request deletion of your account and data.</li>
            <li>Manage your Clerk account settings directly.</li>
            <li>Manage your Stripe billing via the customer portal.</li>
          </ul>
          <p className="mt-2">To exercise these rights, email <strong>{BILKO_CONTACT_EMAIL}</strong>.</p>
        </div>

        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">8. Data Retention</h2>
          <p>Account data is retained while your account is active. Roast history (domain + score) is retained indefinitely for the Wall of Shame feature. Payment records are retained as required by law. You can request deletion at any time.</p>
          <p className="mt-2">Session Manager's website feedback widget sends each report through bilko.run encrypted to the site owner's own desktop. bilko.run stores only the encrypted bytes and cannot read them. It deletes them when the owner's desktop collects them, or after 30 days at most.</p>
        </div>

        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">9. Children</h2>
          <p>bilko.run is not intended for users under 13. We do not knowingly collect data from children.</p>
        </div>

        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">10. Changes</h2>
          <p>We may update this policy. Changes will be posted on this page with an updated date. Continued use of the service constitutes acceptance.</p>
        </div>

        <div>
          <h2 className="text-lg font-bold text-warm-900 mb-2">11. Contact</h2>
          <p>Questions? Email <strong>{BILKO_CONTACT_EMAIL}</strong>.</p>
        </div>
      </div>
    </section>
  );
}
