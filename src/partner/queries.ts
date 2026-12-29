/**
 * Every GraphQL document sent to the Partner API.
 *
 * Two feeds carry everything the reports need:
 *   - `app.events`  — the subscription and install lifecycle (state changes)
 *   - `transactions` — the money actually charged and paid out (cash)
 *
 * The Partner API has no query that lists an organization's apps, so apps are
 * discovered from the `app` field on transactions, from the subject of the
 * organization's install events (`APP_DISCOVERY_QUERY`), and confirmed via
 * `app(id:)`.
 */

/** Money is nullable on several transaction types; always request both halves. */
const MONEY = `{ amount currencyCode }`;

const SHOP = `{ id name myshopifyDomain }`;

const SALE_FIELDS = `
  app { id name }
  shop ${SHOP}
  chargeId
  grossAmount ${MONEY}
  netAmount ${MONEY}
  shopifyFee ${MONEY}
`;

export const TRANSACTIONS_QUERY = /* GraphQL */ `
  query PartnerdexTransactions(
    $after: String
    $createdAtMin: DateTime
    $createdAtMax: DateTime
    $types: [TransactionType!]
    $appId: ID
  ) {
    transactions(
      first: 100
      after: $after
      createdAtMin: $createdAtMin
      createdAtMax: $createdAtMax
      types: $types
      appId: $appId
    ) {
      pageInfo {
        hasNextPage
      }
      edges {
        cursor
        node {
          id
          createdAt
          __typename
          ... on AppSubscriptionSale {
            billingInterval
            ${SALE_FIELDS}
          }
          ... on AppOneTimeSale {
            ${SALE_FIELDS}
          }
          ... on AppUsageSale {
            ${SALE_FIELDS}
          }
          ... on AppSaleAdjustment {
            ${SALE_FIELDS}
          }
          ... on AppSaleCredit {
            ${SALE_FIELDS}
          }
        }
      }
    }
  }
`;

export const APP_EVENTS_QUERY = /* GraphQL */ `
  query PartnerdexAppEvents(
    $appId: ID!
    $after: String
    $occurredAtMin: DateTime
    $occurredAtMax: DateTime
    $types: [AppEventTypes!]
  ) {
    app(id: $appId) {
      id
      name
      events(
        first: 100
        after: $after
        occurredAtMin: $occurredAtMin
        occurredAtMax: $occurredAtMax
        types: $types
      ) {
        pageInfo {
          hasNextPage
        }
        edges {
          cursor
          node {
            type
            occurredAt
            __typename
            shop ${SHOP}
            ... on AppSubscriptionEvent {
              charge {
                id
                name
                test
                billingOn
                amount ${MONEY}
              }
            }
          }
        }
      }
    }
  }
`;

/**
 * The names apps give their usage charges. A usage transaction carries only an
 * amount; the USAGE_CHARGE_APPLIED event carries the charge's name ("Monthly
 * BASIC base fee", "Annual STARTER base fee", ...), which is the one place that
 * says what it paid for. `charge.id` is the usage record the transaction's
 * `chargeId` points at.
 */
export const USAGE_CHARGE_EVENTS_QUERY = /* GraphQL */ `
  query PartnerdexUsageChargeEvents(
    $appId: ID!
    $after: String
    $occurredAtMin: DateTime
  ) {
    app(id: $appId) {
      id
      events(
        first: 100
        after: $after
        occurredAtMin: $occurredAtMin
        types: [USAGE_CHARGE_APPLIED]
      ) {
        pageInfo {
          hasNextPage
        }
        edges {
          cursor
          node {
            type
            occurredAt
            shop ${SHOP}
            ... on UsageChargeApplied {
              charge {
                id
                name
                test
              }
            }
          }
        }
      }
    }
  }
`;

export const APP_QUERY = /* GraphQL */ `
  query PartnerdexApp($appId: ID!) {
    app(id: $appId) {
      id
      name
      apiKey
    }
  }
`;

/**
 * The check run before an organization is saved: does this token open this
 * organization, and what does it reach?
 *
 * Five newest transactions, for the apps on them and nothing else. The
 * organization id is in the endpoint path, so a token from elsewhere is refused
 * before this document is even parsed; what the app names add is the other
 * mistake — a working credential for an organization that is not the one the
 * operator meant. See `src/orgs/verify.ts`.
 *
 * Deliberately not `HEALTHCHECK_QUERY`: that one asks for an id and a date, and
 * an id and a date are not something anybody can recognise.
 */
export const ORGANIZATION_PROBE_QUERY = /* GraphQL */ `
  query PartnerdexOrganizationProbe {
    transactions(first: 5) {
      edges {
        node {
          createdAt
          ... on AppSubscriptionSale {
            app { id name }
          }
          ... on AppOneTimeSale {
            app { id name }
          }
          ... on AppUsageSale {
            app { id name }
          }
        }
      }
    }
  }
`;

/**
 * Every app that somebody installed, across the whole organization.
 *
 * Transactions only ever name an app that has billed through Shopify, so an app
 * that is free — or bills somewhere else — never appeared anywhere in this
 * product: not in a report, and not in the list of apps a listing can be
 * mapped to. The organization-wide `events` feed names the app on every
 * install, whatever it charges, which makes installs the one thing every live
 * app has.
 *
 * Installs only, newest first: the question is "which apps exist", and one
 * event per app answers it.
 *
 * Both ends of the window are always sent. Given only a start, the feed answers
 * with the thirty days *following* it and says nothing about the rest — so a
 * ninety-day look with no end date silently returns the oldest third.
 */
export const APP_DISCOVERY_QUERY = /* GraphQL */ `
  query PartnerdexAppDiscovery(
    $after: String
    $occurredAtMin: DateTime
    $occurredAtMax: DateTime
  ) {
    events(
      first: 100
      after: $after
      orderBy: OCCURRED_AT_DESC
      filter: {
        subjectType: APP
        eventTypes: [RELATIONSHIP_INSTALLED]
        occurredAtMin: $occurredAtMin
        occurredAtMax: $occurredAtMax
      }
    ) {
      edges {
        node {
          subject {
            ... on AppReference {
              id
              name
              apiKey
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

/** Cheap call used by `partnerdex doctor` to prove credentials and scopes work. */
export const HEALTHCHECK_QUERY = /* GraphQL */ `
  query PartnerdexHealthcheck {
    transactions(first: 1) {
      edges {
        node {
          id
          createdAt
        }
      }
    }
  }
`;

/** Subscription lifecycle event types that move MRR. */
export const SUBSCRIPTION_EVENT_TYPES = [
  'SUBSCRIPTION_CHARGE_ACCEPTED',
  'SUBSCRIPTION_CHARGE_ACTIVATED',
  'SUBSCRIPTION_CHARGE_CANCELED',
  'SUBSCRIPTION_CHARGE_DECLINED',
  'SUBSCRIPTION_CHARGE_EXPIRED',
  'SUBSCRIPTION_CHARGE_FROZEN',
  'SUBSCRIPTION_CHARGE_UNFROZEN',
] as const;

/** Install lifecycle event types, used for active-install and logo churn. */
export const RELATIONSHIP_EVENT_TYPES = [
  'RELATIONSHIP_INSTALLED',
  'RELATIONSHIP_UNINSTALLED',
  'RELATIONSHIP_REACTIVATED',
  'RELATIONSHIP_DEACTIVATED',
] as const;

export const SYNCED_EVENT_TYPES = [
  ...SUBSCRIPTION_EVENT_TYPES,
  ...RELATIONSHIP_EVENT_TYPES,
] as const;

export const SALE_TRANSACTION_TYPES = [
  'APP_SUBSCRIPTION_SALE',
  'APP_ONE_TIME_SALE',
  'APP_USAGE_SALE',
  'APP_SALE_ADJUSTMENT',
  'APP_SALE_CREDIT',
] as const;
