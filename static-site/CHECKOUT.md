# Standard listing checkout

This change stays inactive until Stripe and the CMS are ready. Keep the existing public form available until the cutover.

1. In Stripe verify the exact buy.stripe.com link in worker.mjs. Require a live recurring AED 200 price, one unit yearly, with no trial, discounts or optional charges. Record the matching plink ID. Ensure the completion screen tells payers that their listing goes to editorial review.
2. Use the existing dubaixtra-checkout D1 database as DX_DB in Pages. Its table matches checkout.sql. Store a random shared secret of at least 32 bytes as DX_CMS_TOKEN in Pages secrets and as the same WordPress constant. Keep values out of the repository.
3. Set DX_PAYMENT_LINK_ID. Configure Stripe to send checkout.session.completed and checkout.session.async_payment_succeeded to https://dubaixtra.com/listing-payment/webhook and store the signing secret as STRIPE_WEBHOOK_SECRET. Use snapshot events with the session object.
4. Test in isolation before production. Activate DX_BILLING=stripe together with the CMS guard installed as a must-use plugin. Ensure the CMS accepts the trusted header and blocks direct submissions. The unconfigured public form still accepts unpaid drafts. Premium upgrades are separate.
5. Check signed delivery, retry deduplication and one draft with a logo. Monitor failed deliveries. If a processing record remains after a timeout, check WordPress for the Stripe subscription reference before retrying. Abandoned pending records older than three days are pruned on the next checkout.
