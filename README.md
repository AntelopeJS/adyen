<a href="https://github.com/AntelopeJS/antelopejs"><img data-illustration src="./.github/readme/strip.svg" width="100%" alt="PROVIDER · ADYEN: part of AntelopeJS, hexagonal architecture beyond your own code. A glowing button reads Star AntelopeJS."></a>

<div align="center">

# `@antelopejs/adyen`

<a href="https://www.npmjs.com/package/@antelopejs/adyen"><img data-illustration alt="npm" src="https://img.shields.io/npm/v/@antelopejs/adyen?style=for-the-badge&labelColor=000000&color=000000"></a> <a href="./LICENSE"><img data-illustration alt="License" src="https://img.shields.io/npm/l/@antelopejs/adyen?style=for-the-badge&labelColor=000000&color=000000"></a> <a href="https://discord.gg/g4pFt6eXqu"><img data-illustration alt="Discord" src="https://img.shields.io/badge/Discord-18181B?logo=discord&style=for-the-badge&color=000000"></a> <a href="./docs"><img data-illustration alt="Documentation" src="https://img.shields.io/badge/Docs-18181B?style=for-the-badge&color=000000"></a> <a href="https://github.com/AntelopeJS/antelopejs"><img data-illustration alt="Star AntelopeJS" src="https://img.shields.io/github/stars/AntelopeJS/antelopejs?label=Star%20AntelopeJS&style=for-the-badge&labelColor=000000&color=000000&logo=github"></a>

**The Adyen provider for AntelopeJS. It implements portable payments on the Adyen Checkout API.**

[Documentation](#documentation) · [Interfaces](#interfaces) · [All interfaces and providers](https://github.com/AntelopeJS/antelopejs#ecosystem)

</div>

Adyen payments for AntelopeJS. This module implements
`@antelopejs/interface-payment` on Adyen's Checkout API. It covers hosted
checkout, direct payments with authorize and capture, refunds, saved cards
charged off-session, and signed webhooks.

> The module has not run against a real Adyen account yet. Its suite runs
> against a local stand-in built from Adyen's documentation, and
> [Testing](./docs/5.testing.md) says how to run it on a test account.

## Install

```bash
ajs project modules add @antelopejs/adyen
```

The project also needs a database module, such as `@antelopejs/mongodb`.

## Interfaces

| Name    | Install command                  |                                                                  |
| ------- | -------------------------------- | ---------------------------------------------------------------- |
| Payment | `ajs module imports add payment` | [Documentation](https://github.com/AntelopeJS/interface-payment) |

The module adds no Adyen-specific interface. Every call goes through the payment
interface, and the module declines none of them.

### Subscriptions

Wire `@antelopejs/payment-subscriptions` beside this module for
`@antelopejs/interface-subscriptions`. Each renewal it fires reaches Adyen as a
payment without the payer (`ContAuth`), under the `Subscription` model.

## Configuration

```json
{
  "apiKey": "your API key",
  "merchantAccount": "YourCompanyECOM",
  "webhookHmacKey": "the HMAC key of your Standard webhook",
  "liveUrlPrefix": "1797a841fbb37ca7-AdyenDemo"
}
```

Leave `liveUrlPrefix` out to call Adyen's test environment.

| Field                      | Required      | Meaning                                                                                                                                            |
| -------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`                   | Yes           | The API key of a web service credential.                                                                                                           |
| `merchantAccount`          | Yes           | The merchant account of every payment.                                                                                                             |
| `liveUrlPrefix`            | In production | The merchant's prefix for the live host, from the live Customer Area (_Developers_ › _API URLs_ › _Prefix_).                                       |
| `webhookHmacKey`           | For webhooks  | The HMAC key of the Standard webhook, in hexadecimal. Give a list of keys while you change it.                                                     |
| `recurringProcessingModel` | No            | `Subscription` (default) or `UnscheduledCardOnFile`. What the module declares to the card schemes for saved methods and their off-session charges. |
| `checkoutCountryCode`      | No            | The country of every hosted page, which decides the payment methods it offers.                                                                     |
| `checkoutThemeId`          | No            | The theme of the hosted page, from the Customer Area.                                                                                              |
| `baseUrl`                  | No            | Replaces the URL of the Checkout API, version included, for a stand-in or a proxy.                                                                 |
| `accounts`                 | No            | More accounts, keyed by the name callers pass as the interface's trailing `provider` argument. Each one takes the fields above.                    |
| `timeoutMs`                | No            | How long one call to Adyen may take, retries included, in milliseconds. Default `30000`. Set once for every account.                               |
| `settleTimeoutMs`          | No            | How long a capture or a cancel waits for its webhook, in milliseconds. Default `10000`. Set once for every account.                                |

A consumer calls `VerifyWebhook` from its own route.

## Behaviour worth knowing

- **Webhooks are required.** Adyen reports captures, cancels, refunds, redirects
  and hosted pages only by webhook, and has no call that reads them back.
- **The module keeps records in your database.** `GetPayment`, `GetRefund`,
  `GetCustomer` and `GetCheckoutSession` read them. They hold no card data.
- **Adyen signs eight fields of a webhook.** The module trusts those and nothing
  else in the body.
- **Hosted Checkout has one return address.** Every payer comes back to
  `successUrl`, and Adyen never uses `cancelUrl`.
- **A lost answer can be replayed for 7 days.** After that, the module refuses
  to send the request again, because Adyen may have forgotten its key.
- **Amounts in `CLP`, `ISK`, `CVE` and `IDR` are converted**, because Adyen
  counts them with other decimals than ISO 4217.

## Documentation

| Document                                                            | Contents                                                                    |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [Introduction](./docs/1.introduction.md)                            | What maps to what, the records, accounts, test and live                     |
| [Payments](./docs/2.payments.md)                                    | Direct payments, 3D Secure, authorize and capture, refunds, amounts, errors |
| [Customers and hosted checkout](./docs/3.customers-and-checkout.md) | Customers, saved methods, off-session charges, Hosted Checkout              |
| [Webhooks](./docs/4.webhooks.md)                                    | The setup, verification, the event mapping                                  |
| [Testing](./docs/5.testing.md)                                      | The stand-in, the run on a real account, what each proves                   |

## Compatibility

<!-- antelopejs-docs-compat:start -->

| Package                          | Supported | Tested with |
| -------------------------------- | --------- | ----------- |
| `@antelopejs/interface-core`     | `~0.5.1`  | `0.5.5`     |
| `@antelopejs/interface-database` | `~0.4.5`  | `0.4.6`     |
| `@antelopejs/interface-payment`  | `~0.2.1`  | `0.2.4`     |

<!-- antelopejs-docs-compat:end -->

## Part of AntelopeJS

This package belongs to [AntelopeJS](https://github.com/AntelopeJS/antelopejs), the TypeScript framework where modules depend on contracts and the application chooses the provider. The open-source back office [AntelopeJS DMS](https://github.com/AntelopeJS/dms) is built on it.

<!-- antelopejs-framework-modules:start -->

| Area         | Contracts                                                                                                                                                                                                                                                                                                                                                                                                                  | Providers                                                                                                                                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API          | [`interface-api`](https://github.com/AntelopeJS/interface-api) · [`interface-api-util`](https://github.com/AntelopeJS/interface-api-util) · [`interface-data-api`](https://github.com/AntelopeJS/interface-data-api)                                                                                                                                                                                                       | [`api`](https://github.com/AntelopeJS/api)                                                                                                                                                                                                          |
| Auth         | [`interface-auth`](https://github.com/AntelopeJS/interface-auth)                                                                                                                                                                                                                                                                                                                                                           | [`auth-jwt`](https://github.com/AntelopeJS/auth-jwt)                                                                                                                                                                                                |
| Database     | [`interface-database`](https://github.com/AntelopeJS/interface-database) · [`interface-database-decorators`](https://github.com/AntelopeJS/interface-database-decorators) · [`interface-database-catalog`](https://github.com/AntelopeJS/interface-database-catalog) · [`interface-mongodb`](https://github.com/AntelopeJS/interface-mongodb) · [`interface-rethinkdb`](https://github.com/AntelopeJS/interface-rethinkdb) | [`postgres`](https://github.com/AntelopeJS/postgres) · [`mysql`](https://github.com/AntelopeJS/mysql) · [`mongodb`](https://github.com/AntelopeJS/mongodb) · [`rethinkdb`](https://github.com/AntelopeJS/rethinkdb)                                 |
| Redis        | [`interface-redis`](https://github.com/AntelopeJS/interface-redis) · [`interface-redis-scheduler`](https://github.com/AntelopeJS/interface-redis-scheduler)                                                                                                                                                                                                                                                                | [`redis`](https://github.com/AntelopeJS/redis)                                                                                                                                                                                                      |
| Email        | [`interface-email`](https://github.com/AntelopeJS/interface-email)                                                                                                                                                                                                                                                                                                                                                         | [`nodemailer`](https://github.com/AntelopeJS/nodemailer) · [`brevo`](https://github.com/AntelopeJS/brevo)                                                                                                                                           |
| File storage | [`interface-file-storage`](https://github.com/AntelopeJS/interface-file-storage)                                                                                                                                                                                                                                                                                                                                           | [`file-storage-local`](https://github.com/AntelopeJS/file-storage-local) · [`file-storage-s3`](https://github.com/AntelopeJS/file-storage-s3)                                                                                                       |
| Payments     | [`interface-payment`](https://github.com/AntelopeJS/interface-payment) · [`interface-subscriptions`](https://github.com/AntelopeJS/interface-subscriptions) · [`interface-stripe`](https://github.com/AntelopeJS/interface-stripe)                                                                                                                                                                                         | [`stripe`](https://github.com/AntelopeJS/stripe) · [`mollie`](https://github.com/AntelopeJS/mollie) · [`checkout-com`](https://github.com/AntelopeJS/checkout-com) · [`payment-subscriptions`](https://github.com/AntelopeJS/payment-subscriptions) |

<!-- antelopejs-framework-modules:end -->

## License

This project uses the Apache License 2.0. The [LICENSE](LICENSE) file has the
full text.
