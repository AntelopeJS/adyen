---
name: adyen
description: The AntelopeJS Adyen module — implements @antelopejs/interface-payment on Adyen's Checkout API (Hosted Checkout, direct payments with 3DS redirects, authorize/capture, refunds, saved cards charged off-session, HMAC-signed Standard webhooks). Use when wiring "@antelopejs/adyen" into a project, configuring its API key, merchant account, live URL prefix or webhook HMAC key, adding subscriptions on Adyen, or debugging an Adyen payment, decline, refund or webhook through the payment interface.
category: antelopejs-module
tags: [payment, adyen, checkout, webhook, antelopejs]
---

# adyen

Implements the payment interface on Adyen. Consumers code against
`@antelopejs/interface-payment` (see its skill); this module is what you wire.

## Wiring

```ts
modules: {
  payments: {
    source: { type: "package", package: "@antelopejs/adyen" },
    config: {
      apiKey: "…",
      merchantAccount: "YourCompanyECOM",
      webhookHmacKey: "…",       // hexadecimal, from the Standard webhook
      liveUrlPrefix: "1797a841fbb37ca7-AdyenDemo", // production only
    },
  },
}
```

A database module (such as `@antelopejs/mongodb`) must be wired too: Adyen has
no call that reads a payment, so the module keeps its own records.

Optional: `recurringProcessingModel` (`Subscription` | `UnscheduledCardOnFile`),
`checkoutCountryCode`, `checkoutThemeId`, `accounts` (more accounts for the
trailing `provider` argument), `timeoutMs`, `settleTimeoutMs`, `baseUrl`.

For subscriptions, wire `@antelopejs/payment-subscriptions` beside it.

## What differs from Stripe

- `paymentMethod` is a saved method's identifier, or
  `JSON.stringify(state.data)` from Adyen's Drop-in or a Component.
- Captures, cancels, refunds, redirects and hosted pages settle **only by
  webhook**. Without a working webhook they stay `pending` or
  `requires_action`.
- `CapturePayment` and `CancelPayment` wait up to `settleTimeoutMs` for that
  webhook, then return `pending`.
- One capture per payment; Adyen releases the rest.
- Hosted Checkout sends every payer to `successUrl`. `cancelUrl` is never used.
- A refused attempt on an open hosted page gives no event: the payer can try
  again. A pending attempt refused after the page expired gives `payment.failed`.
- A payer can split a hosted page over a gift card and another method. The
  payment counts as paid only at `ORDER_CLOSED`, and its captures, cancels and
  refunds are made in the Customer Area (`split_payment` error otherwise).
- `GetPayment` knows only payments made through the module.
- `CLP`, `ISK`, `CVE` and `IDR` amounts are converted; an amount Adyen cannot
  express is refused (`invalid_amount`).
- A replay of a request that never got an answer works for 7 days, then fails
  with `replay_window_expired`.

## Webhooks

Create a **Standard webhook** (JSON, default events plus `OFFER_CLOSED`) and set
its HMAC key as `webhookHmacKey`. Call
`VerifyWebhook({ body: rawBody, headers })` from your route. While changing the
key, set a list: `[new, old]`. De-duplicate on `event.id`. `createdAt` is when
the module first verified the event, because Adyen does not sign its date.

## Debugging

- Every payment stays `pending` or `requires_action`: the webhook does not reach
  the route, or the route rejects it.
- `WebhookVerificationError` on genuine deliveries: `webhookHmacKey` belongs to
  another webhook, or to test instead of live.
- `PaymentError` `901`: the API key does not cover `merchantAccount`.
- `PaymentError` `000` with status 401 in production: a test key, or no
  `liveUrlPrefix`.
- `failure.providerCode` is Adyen's `refusalReasonCode` (12 not enough balance,
  6 expired card, …). A decline learned from a webhook has none. An off-session
  charge that needs the payer carries Adyen's `resultCode` instead.
- `idempotency_key_reused`: the key already made a payment, capture or refund of
  another amount.
- `No such payment method: the paymentMethod of this request`: Adyen did not find
  the method, or `paymentMethod` is neither a saved method's identifier nor plain
  `JSON.stringify(state.data)`, for example because it was encoded twice.
- A logged "refused to reverse" warning: a payer paid after the cancel and still
  has to be refunded in the Customer Area.

## Testing

`pnpm test` runs against a stand-in built from Adyen's documentation. Set
`ADYEN_API_KEY`, `ADYEN_MERCHANT_ACCOUNT`, `ADYEN_HMAC_KEY` and
`ADYEN_WEBHOOK_PORT` to run the same suite on a test account, which has not been
done yet. See `docs/5.testing.md`.
