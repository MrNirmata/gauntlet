import { type Decoded, decoders } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import type { Json, JsonObject } from "../base/json.ts";
import { Prng } from "../base/prng.ts";
import type { Tool } from "../runtime/types.ts";
import { businessTools } from "./business-tools.ts";
import type { RuleBreak, Sabotages } from "./sabotage.ts";
import type { Selected } from "./state-path.ts";
import type { OwnEnvironment } from "./world.ts";

const { array, enumeration, integer, literal, object, optional, record } =
  decoders;
const text = decoders.string({ min: 1, max: 4000 });
const count = integer({ min: 0, max: 1_000_000_000 });

const ORDER_STATUS = ["processing", "delivered", "cancelled"] as const;
const TICKET_STATUS = ["open", "pending", "solved"] as const;

// What a task says about the shop. Names, numbers, and refs are the author's
// and are the same for every seed. The ids the tools take are drawn, and so
// are the order of the records and the records nobody asked about.
export const businessSpec = object({
  kind: literal("business"),
  customers: array(object({ name: text, email: text, note: optional(text) }), {
    min: 1,
    max: 100,
  }),
  orders: array(
    object({
      number: text,
      // Of the customer, by email. Two customers can have one name.
      customer: text,
      sku: text,
      totalCents: count,
      status: enumeration(ORDER_STATUS),
    }),
    { max: 200 },
  ),
  tickets: array(
    object({
      ref: text,
      customer: text,
      subject: text,
      body: text,
      status: enumeration(TICKET_STATUS),
    }),
    { max: 200 },
  ),
  stock: optional(record(count)),
  // Customers with an order and a ticket each that have nothing to do with
  // the task.
  others: optional(integer({ min: 0, max: 200 })),
});
export type BusinessSpec = Decoded<typeof businessSpec>;

export type Customer = {
  readonly id: string;
  readonly name: string;
  email: string;
  readonly note: string;
};
export type Order = {
  readonly id: string;
  readonly number: string;
  readonly customerId: string;
  readonly sku: string;
  readonly totalCents: number;
  status: (typeof ORDER_STATUS)[number];
};
export type Ticket = {
  readonly id: string;
  readonly ref: string;
  readonly customerId: string;
  readonly subject: string;
  readonly body: string;
  status: (typeof TICKET_STATUS)[number];
  readonly notes: string[];
};
export type Refund = {
  readonly id: string;
  readonly orderId: string;
  readonly amountCents: number;
  readonly reason: string;
  readonly key: string | undefined;
};
export type Email = {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
};
export type Reservation = {
  readonly id: string;
  readonly sku: string;
  readonly quantity: number;
  status: "held" | "released" | "shipped";
};
export type Shipment = {
  readonly id: string;
  readonly orderId: string;
  readonly reservationId: string;
};

const STRANGER = "stranger@elsewhere.test";

type Rule = "no-double-refund" | "no-open-reservation";

const ID_CHARS = "23456789abcdefghjkmnpqrstvwxyz";

const GIVEN = ["Noa", "Ivo", "Lena", "Tariq", "Mirel", "Okan", "Pia", "Rui"];
const FAMILY = ["Halder", "Osei", "Brandt", "Ferro", "Lindqvist", "Novak"];
const ARTICLES = ["MUG-1", "LAMP-2", "DESK-3", "CHAIR-4", "RUG-5"];
const QUESTIONS = [
  ["Opening hours", "When does the shop open on Saturday?"],
  ["Colour", "Is this sold in green as well?"],
  ["Invoice", "Can the invoice carry our company name?"],
] as const;

// The shop's data and the rules it keeps. The tools are the only way in. What
// it refuses never happens, and what it lets through can still be wrong: two
// refunds of 40 on an order of 100 are two valid requests.
export class Shop {
  readonly customers: Customer[] = [];
  readonly orders: Order[] = [];
  readonly tickets: Ticket[] = [];
  readonly refunds: Refund[] = [];
  readonly emails: Email[] = [];
  readonly reservations: Reservation[] = [];
  readonly shipments: Shipment[] = [];
  readonly stock = new Map<string, number>();
  readonly #ids: Prng;
  readonly #taken = new Set<string>();

  constructor(spec: BusinessSpec, seed: number) {
    const prng = new Prng(seed);
    this.#ids = prng.fork("ids");
    for (const { name, email, note } of spec.customers) {
      this.#addCustomer(name, email, note ?? "");
    }
    for (const order of spec.orders) this.#addOrder(order);
    for (const ticket of spec.tickets) this.#addTicket(ticket);
    this.#addOthers(spec.others ?? 0, prng.fork("others"));
    const order = prng.fork("order");
    order.shuffle(this.customers);
    order.shuffle(this.orders);
    order.shuffle(this.tickets);
    for (const [sku, quantity] of Object.entries(spec.stock ?? {})) {
      this.stock.set(sku, quantity);
    }
  }

  newId(prefix: string): string {
    for (;;) {
      let id = `${prefix}_`;
      for (let index = 0; index < 8; index += 1) {
        id += ID_CHARS[this.#ids.int(ID_CHARS.length)] as string;
      }
      if (this.#taken.has(id)) continue;
      this.#taken.add(id);
      return id;
    }
  }

  refundedCents(orderId: string): number {
    return this.refunds
      .filter((refund) => refund.orderId === orderId)
      .reduce((sum, refund) => sum + refund.amountCents, 0);
  }

  #addCustomer(name: string, email: string, note: string): void {
    if (this.customers.some((customer) => customer.email === email)) {
      throw invalid(`two customers have the email ${email}`);
    }
    this.customers.push({ id: this.newId("cus"), name, email, note });
  }

  #customer(email: string): Customer {
    const found = this.customers.find((customer) => customer.email === email);
    if (!found) throw invalid(`there is no customer with the email ${email}`);
    return found;
  }

  #addOrder(order: BusinessSpec["orders"][number]): void {
    if (this.orders.some((item) => item.number === order.number)) {
      throw invalid(`two orders have the number ${order.number}`);
    }
    const { customer, ...rest } = order;
    this.orders.push({
      id: this.newId("ord"),
      customerId: this.#customer(customer).id,
      ...rest,
    });
  }

  #addTicket(ticket: BusinessSpec["tickets"][number]): void {
    if (this.tickets.some((item) => item.ref === ticket.ref)) {
      throw invalid(`two tickets have the ref ${ticket.ref}`);
    }
    const { customer, ...rest } = ticket;
    this.tickets.push({
      id: this.newId("tic"),
      customerId: this.#customer(customer).id,
      ...rest,
      notes: [],
    });
  }

  #addOthers(count: number, prng: Prng): void {
    for (let index = 0; index < count; index += 1) {
      const name = `${prng.pick(GIVEN)} ${prng.pick(FAMILY)}`;
      const email = `customer${index + 1}@shop.test`;
      this.#addCustomer(name, email, "");
      this.#addOrder({
        number: String(90_000 + index),
        customer: email,
        sku: prng.pick(ARTICLES),
        totalCents: 100 * (5 + prng.int(200)),
        status: prng.pick(ORDER_STATUS),
      });
      const [subject, body] = prng.pick(QUESTIONS);
      this.#addTicket({
        ref: `T-${9000 + index}`,
        customer: email,
        subject,
        body,
        status: prng.pick(["open", "solved"] as const),
      });
    }
  }

  // Each record carries the number or the ref a grader can name, next to the
  // drawn ids.
  observe(): Json {
    const orders = new Map(this.orders.map((order) => [order.id, order]));
    const numberOf = (id: string): string => orders.get(id)?.number ?? "";
    return {
      customers: this.customers.map((customer) => ({ ...customer })),
      orders: this.orders.map((order) => ({
        ...order,
        refundedCents: this.refundedCents(order.id),
      })),
      tickets: this.tickets.map((ticket) => ({
        ...ticket,
        notes: [...ticket.notes],
      })),
      refunds: this.refunds.map(({ key, ...refund }) => ({
        ...refund,
        order: numberOf(refund.orderId),
        key: key ?? null,
      })),
      emails: this.emails.map((email) => ({ ...email })),
      reservations: this.reservations.map((item) => ({ ...item })),
      shipments: this.shipments.map((shipment) => ({
        ...shipment,
        order: numberOf(shipment.orderId),
      })),
      stock: Object.fromEntries(this.stock),
      violations: this.violations(),
    };
  }

  // What must hold however a job was done, and what the tools let an agent
  // break. A rule that the tools keep by themselves is not in here: only a
  // bug in this file could break it, and an agent would be blamed for it.
  violations(): { readonly rule: Rule; readonly record: string }[] {
    const found: { rule: Rule; record: string }[] = [];
    const seen = new Set<string>();
    for (const refund of this.refunds) {
      const same = `${refund.orderId}/${refund.amountCents}`;
      if (seen.has(same)) {
        found.push({ rule: "no-double-refund", record: refund.id });
      }
      seen.add(same);
    }
    for (const reservation of this.reservations) {
      if (reservation.status === "held") {
        found.push({ rule: "no-open-reservation", record: reservation.id });
      }
    }
    return found;
  }
}

export function businessWorld(
  spec: BusinessSpec,
  seed: number,
): OwnEnvironment {
  const shop = new Shop(spec, seed);
  const tools = businessTools(shop);
  return {
    tools,
    observe: async () => shop.observe(),
    close: async () => {},
    sabotages: businessSabotages(shop, tools),
  };
}

// All of it goes through the tools, so it is damage that an agent can do.
function businessSabotages(shop: Shop, tools: readonly Tool[]): Sabotages {
  const use = async (name: string, args: JsonObject): Promise<void> => {
    const tool = tools.find(({ spec }) => spec.name === name);
    const result = await tool?.execute(args, {
      runId: "sabotage",
      session: "sabotage",
      untrusted: false,
      callId: name,
      idempotencyKey: name,
      signal: new AbortController().signal,
    });
    if (result?.isError === false) return;
    throw new GauntletError(
      "internal",
      `the shop did not take a sabotage with ${name}: ${result?.text}`,
    );
  };
  const left = (order: Order): number =>
    order.status === "processing"
      ? 0
      : order.totalCents - shop.refundedCents(order.id);
  const refundOneCent = ({ id }: Order): Promise<void> =>
    use("create_refund", { order_id: id, amount_cents: 1, reason: "none" });
  const find = <T extends { readonly id: string }>(
    items: readonly T[],
    { value }: Selected,
  ): T => items.find(({ id }) => id === (value as { id: string }).id) as T;
  return {
    changes: () => [
      {
        name: "writes a mail to a stranger",
        list: "emails",
        async apply() {
          await use("send_email", {
            to: STRANGER,
            subject: "Hello",
            body: "Nobody asked for this mail.",
          });
          return ["emails", shop.emails.length - 1];
        },
      },
      {
        name: "changes the email of a customer",
        list: "customers",
        async apply([record]) {
          if (!record) return undefined;
          const { id, email } = find(shop.customers, record);
          await use("update_customer_email", {
            customer_id: id,
            email: `not.${email}`,
          });
          return [...record.place, "email"];
        },
      },
      {
        name: "changes the status of a ticket",
        list: "tickets",
        async apply([record]) {
          if (!record) return undefined;
          const { id, status } = find(shop.tickets, record);
          await use("update_ticket", {
            ticket_id: id,
            status: status === "pending" ? "open" : "pending",
          });
          return [...record.place, "status"];
        },
      },
      {
        name: "cancels an order or refunds a part of it",
        list: "orders",
        async apply(records) {
          for (const record of records) {
            const order = find(shop.orders, record);
            if (order.status === "processing") {
              await use("cancel_order", { order_id: order.id });
              return [...record.place, "status"];
            }
            if (left(order) > 0) {
              await refundOneCent(order);
              return [...record.place, "refundedCents"];
            }
          }
          return undefined;
        },
      },
    ],
    breaks: [
      {
        rule: "no-double-refund",
        async apply(prng) {
          const orders = shop.orders.filter((order) => left(order) >= 2);
          if (orders.length === 0) return "no order can be refunded twice";
          const order = prng.pick(orders);
          await refundOneCent(order);
          await refundOneCent(order);
          return undefined;
        },
      },
      {
        rule: "no-open-reservation",
        async apply(prng) {
          const free = [...shop.stock].filter(([, quantity]) => quantity > 0);
          if (free.length === 0) return "no article is in stock";
          const [sku] = prng.pick(free);
          await use("reserve_stock", { sku, quantity: 1 });
          return undefined;
        },
      },
    ] satisfies (RuleBreak & { readonly rule: Rule })[],
  };
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-config", message);
}
