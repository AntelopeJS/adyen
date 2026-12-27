# Stand-in sources

The stand-in answers from Adyen's published examples and follows Adyen's
published rules. This page names the source of each one, all read on
2026-12-22. `spec` below stands for the OpenAPI documents of
[Adyen/adyen-openapi](https://github.com/Adyen/adyen-openapi) at commit
`a773487`.

## Fixtures

Each body is copied from an example of the specification. The stand-in changes
only the fields a request decides: identifiers, amounts, references, links,
dates and signatures. The token in the `AUTHORISATION` example is a placeholder,
because secret scanners take Adyen's example for a real one.

| Fixture                               | Source in `spec`                                                                                           |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `answers.json` `payment`              | `CheckoutService-v72.json`, example `post-payments-card-securedfields-200`                                 |
| `answers.json` `redirect`             | same, example `post-payments-ideal-200`                                                                    |
| `answers.json` `session`              | same, example `post-sessions-00.success-201`                                                               |
| `answers.json` `capture`              | same, example `post-payments-paymentPspReference-captures-capture-201`                                     |
| `answers.json` `cancel`               | same, example `post-payments-paymentPspReference-cancels-cancel-with-psp-reference-201`                    |
| `answers.json` `refund`               | same, example `post-payments-paymentPspReference-refunds-refund-201`                                       |
| `answers.json` `reversal`             | same, example `post-payments-paymentPspReference-reversals-reversal-201`                                   |
| `answers.json` `storedPaymentMethods` | same, example `get-storedPaymentMethods-success-200`                                                       |
| `answers.json` errors                 | same, examples `generic-400`, `generic-401`, `generic-403` and `generic-422`                               |
| `requests.json`                       | same, the `required` and `properties` of each request schema, `PaymentRequest` to `PaymentReversalRequest` |
| `notifications.json`                  | `Webhooks-v1.json`, the first example of each event code                                                   |

## HTTP

| Behaviour                                                                                | Source                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 401 without the API key, 403 `901` for a merchant account the key does not cover         | `spec` `generic-401` and `generic-403`; [error-codes](https://docs.adyen.com/development-resources/error-codes)         |
| 422 `158` for a missing field, `14_030` for a missing `returnUrl`                        | [error-codes](https://docs.adyen.com/development-resources/error-codes)                                                 |
| A replayed `idempotency-key` gets the first answer again, and only a POST takes one      | [api-idempotency](https://docs.adyen.com/development-resources/api-idempotency)                                         |
| A key holds at most 64 characters                                                        | same page                                                                                                               |
| 422 `704` with `transient-error: true` for a duplicate sent while the first is in flight | same page, "Transient errors"                                                                                           |
| 503 `703` with `transient-error: true`, when a test asks for it                          | same page, "Designing for resilience"                                                                                   |
| An idle connection closes after 60 seconds                                               | [live-endpoints#connection-keepalive](https://docs.adyen.com/development-resources/live-endpoints#connection-keepalive) |
| No `Keep-Alive` header announces that limit                                              | Observed on `checkout-test.adyen.com`, 2026-12-22, on an unauthenticated request                                        |

## Payments

| Behaviour                                                                                                      | Source                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Test cards 4111 1111 1111 1111 and 4917 6100 0000 0000, sent with the `test_` prefix                           | [test-card-numbers](https://docs.adyen.com/development-resources/test-cards-and-credentials/test-card-numbers)                                                                                                                                       |
| `holderName` `DECLINED`, `CARD_EXPIRED` and `NOT_ENOUGH_BALANCE` refuse the payment                            | [result-codes](https://docs.adyen.com/development-resources/testing/result-codes)                                                                                                                                                                    |
| Refusal codes 2, 6, 11 and 12, and their wording                                                               | [refusal-reasons](https://docs.adyen.com/development-resources/refusal-reasons)                                                                                                                                                                      |
| Opening the redirect decides the payment, with no `/payments/details` call                                     | [web-component](https://docs.adyen.com/online-payments/3d-secure/redirect-3ds2/web-component); "Authorization before redirect" in [migrate-to-checkout-api](https://docs.adyen.com/online-payments/upgrade-your-integration/migrate-to-checkout-api) |
| `RedirectShopper` for an enrolled card, when the request carries `browserInfo` and `origin`                    | [redirect-3ds2](https://docs.adyen.com/online-payments/3d-secure/redirect-3ds2)                                                                                                                                                                      |
| A payment without a capture setting is captured at once, unless the account captures manually                  | [capture#types-of-capture](https://docs.adyen.com/online-payments/capture#types-of-capture)                                                                                                                                                          |
| `captureDelayHours` and `additionalData.manualCapture` override the account's setting                          | [capture#manual-capture](https://docs.adyen.com/online-payments/capture#manual-capture)                                                                                                                                                              |
| `CAPTURE_FAILED` and `REFUND_FAILED` carry the `pspReference` of the capture or refund request                 | [capture](https://docs.adyen.com/online-payments/capture), [refund](https://docs.adyen.com/online-payments/refund)                                                                                                                                   |
| No `CAPTURE` webhook for an automatic capture                                                                  | [capture#delayed-automatic-capture](https://docs.adyen.com/online-payments/capture#delayed-automatic-capture)                                                                                                                                        |
| A partial capture releases the rest                                                                            | [capture#partial-manual-capture](https://docs.adyen.com/online-payments/capture#partial-manual-capture)                                                                                                                                              |
| Captures, cancels and refunds answer 201 `received`, and a webhook gives the outcome                           | [capture](https://docs.adyen.com/online-payments/capture), [cancel](https://docs.adyen.com/online-payments/cancel), [refund](https://docs.adyen.com/online-payments/refund)                                                                          |
| The `reason` of a refused capture, cancel or refund                                                            | the "failure reasons" tables of the same pages                                                                                                                                                                                                       |
| `holderName` `capture failed` and `refund failed` succeed first, then send `CAPTURE_FAILED` or `REFUND_FAILED` | [capture#testing-failed-captures](https://docs.adyen.com/online-payments/capture#testing-failed-captures), [refund#test-failed-refunds](https://docs.adyen.com/online-payments/refund#test-failed-refunds)                                           |
| A reversal cancels or refunds, and reports `CANCEL_OR_REFUND`                                                  | [reversal](https://docs.adyen.com/online-payments/reversal)                                                                                                                                                                                          |

## Tokens and hosted pages

| Behaviour                                                                                      | Source                                                                                                                 |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `storePaymentMethod` with a `shopperReference` returns the token in `additionalData`           | [create-tokens](https://docs.adyen.com/online-payments/tokenization/create-tokens)                                     |
| Tokens are listed and deleted beside their `shopperReference`, and 204 answers a deletion      | [managing-tokens](https://docs.adyen.com/online-payments/tokenization/managing-tokens); `spec` `/storedPaymentMethods` |
| 422 `803` for a token that shopper does not have                                               | [error-codes](https://docs.adyen.com/development-resources/error-codes)                                                |
| `POST /sessions` with `mode: hosted` returns the page's `url` and an `expiresAt` one hour away | [hosted-checkout](https://docs.adyen.com/standard/integration/hosted-checkout)                                         |

## Webhooks

| Behaviour                                                                                                                                                                                                                        | Source                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The eight signed fields, their order, and the signature in `additionalData.hmacSignature`, all computed by `@adyen/api-library`                                                                                                  | [verify-hmac-signatures](https://docs.adyen.com/development-resources/webhooks/secure-webhooks/verify-hmac-signatures)                                                                        |
| One notification in each JSON delivery                                                                                                                                                                                           | [webhook-types#payments-webhook-structure](https://docs.adyen.com/development-resources/webhooks/webhook-types#payments-webhook-structure)                                                    |
| A delivery without a 2xx answer is sent again                                                                                                                                                                                    | [troubleshoot#retry-queue](https://docs.adyen.com/development-resources/webhooks/troubleshoot#retry-queue)                                                                                    |
| `success: "false"` for a refused payment, capture, cancel or refund; `"true"` for `CAPTURE_FAILED` and `REFUND_FAILED`                                                                                                           | `spec` `Webhooks-v1.json`, the example of each event                                                                                                                                          |
| An amount below the price opens an order: `ORDER_OPENED`, one `AUTHORISATION` for each part with its own amount, then `ORDER_CLOSED` with `success: "true"` when the parts cover the price, or `"false"` when the payer gives up | [partial-payments](https://docs.adyen.com/online-payments/partial-payments); [gift cards, "Partial payments"](https://docs.adyen.com/payment-methods/gift-cards/web-drop-in#partial-payments) |
| A reversal of one payment of a paid order returns the whole order                                                                                                                                                                | [partial-payments#cancel-completed-order](https://docs.adyen.com/online-payments/partial-payments#cancel-completed-order)                                                                     |
| `EXPIRE` and `OFFER_CLOSED`                                                                                                                                                                                                      | [webhook-types](https://docs.adyen.com/development-resources/webhooks/webhook-types)                                                                                                          |

## Where the documentation is silent

The stand-in had to choose here. A run on a real account checks these first.

- The webhook of a capture, cancel or refund carries the payment's
  `merchantReference`. Adyen's pages show both that one and the modification's
  own. The tests cover both, through `isModificationReferenceEchoed`.
- An unknown field gets 400 `702`, and an over-long idempotency key 400. The
  wording of both messages is the stand-in's.
- An off-session payment, or one without `browserInfo`, never needs the payer.
- A hosted page pays with `payHostedPage`, and stays open after a refusal.
- `ORDER_OPENED` and `ORDER_CLOSED` carry the session's reference and the full
  price. Adyen's pages say neither for an order its page opens. The module needs
  the reference, and does not read the amount.
- Webhooks go out in order, right after the call they are about, and are sent
  again after 50 milliseconds. Adyen promises no order and waits longer. The
  tests that depend on order hold the queue and send their own.
