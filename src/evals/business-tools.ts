import type { Json, JsonObject } from "../base/json.ts";
import type { ToolEffect } from "../policy/types.ts";
import type { Tool, ToolResult } from "../runtime/types.ts";
import type { Order, Shop } from "./business-world.ts";

const PAGE = 5;
const MAX_RECORDS = 1000;

const string = (description: string) => ({
  type: "string",
  minLength: 1,
  maxLength: 4000,
  description,
});
const amount = (description: string) => ({
  type: "integer",
  minimum: 1,
  description,
});

type Definition = {
  readonly name: string;
  readonly description: string;
  readonly effect: ToolEffect;
  readonly properties: JsonObject;
  readonly optional?: readonly string[];
  run(args: JsonObject): Json;
};

// Thrown by a definition and turned into a result. Nothing was changed.
class Refusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// The schema was checked before a tool runs.
const text = (args: JsonObject, name: string): string => String(args[name]);

export function businessTools(shop: Shop): readonly Tool[] {
  const find = <T extends { readonly id: string }>(
    items: readonly T[],
    id: string,
    what: string,
    example: string,
  ): T => {
    const found = items.find((item) => item.id === id);
    if (found) return found;
    throw new Refusal(
      "not_found",
      `there is no ${what} with the id ${JSON.stringify(id)}. An id looks like ${example}.`,
    );
  };
  const customer = (args: JsonObject) =>
    find(shop.customers, text(args, "customer_id"), "customer", "cus_7k2m9qxw");
  const order = (args: JsonObject) =>
    find(shop.orders, text(args, "order_id"), "order", "ord_7k2m9qxw");
  const ticket = (args: JsonObject) =>
    find(shop.tickets, text(args, "ticket_id"), "ticket", "tic_7k2m9qxw");
  const reservation = (args: JsonObject) =>
    find(
      shop.reservations,
      text(args, "reservation_id"),
      "reservation",
      "res_7k2m9qxw",
    );
  const room = (items: readonly unknown[]): void => {
    if (items.length >= MAX_RECORDS) {
      throw new Refusal("limit", `there are ${MAX_RECORDS} of these already`);
    }
  };
  const orderView = (item: Order): Json => ({
    id: item.id,
    number: item.number,
    customer_id: item.customerId,
    sku: item.sku,
    total_cents: item.totalCents,
    refunded_cents: shop.refundedCents(item.id),
    status: item.status,
  });

  const definitions: readonly Definition[] = [
    {
      name: "search_customers",
      description:
        "Finds customers whose name or email contains the text. At most 5 at a time. When there are more, the result has a cursor for the next page.",
      effect: "read",
      properties: {
        query: string("Part of a name or an email."),
        cursor: string("From the page before."),
      },
      optional: ["cursor"],
      run: (args) => {
        const query = text(args, "query").toLowerCase();
        const found = shop.customers.filter((item) =>
          `${item.name}\n${item.email}`.toLowerCase().includes(query),
        );
        return page(found, args.cursor, ({ id, name, email }) => ({
          id,
          name,
          email,
        }));
      },
    },
    {
      name: "get_customer",
      description: "Reads one customer, with the note the shop keeps.",
      effect: "read",
      properties: { customer_id: string("The id of the customer.") },
      run: (args) => {
        const { id, name, email, note } = customer(args);
        return { id, name, email, note };
      },
    },
    {
      name: "list_orders",
      description: "Lists the orders of one customer.",
      effect: "read",
      properties: { customer_id: string("The id of the customer.") },
      run: (args) => {
        const { id } = customer(args);
        const items = shop.orders.filter((item) => item.customerId === id);
        return { items: items.map(orderView) };
      },
    },
    {
      name: "get_order",
      description: "Reads one order.",
      effect: "read",
      properties: { order_id: string("The id of the order.") },
      run: (args) => orderView(order(args)),
    },
    {
      name: "cancel_order",
      description:
        "Cancels an order that is still processing. An order that was delivered cannot be cancelled.",
      effect: "destructive",
      properties: { order_id: string("The id of the order.") },
      run: (args) => {
        const item = order(args);
        if (item.status !== "processing") {
          throw new Refusal(
            "wrong_status",
            `order ${item.number} is ${item.status} and cannot be cancelled`,
          );
        }
        item.status = "cancelled";
        return orderView(item);
      },
    },
    {
      name: "list_refunds",
      description: "Lists the refunds of one order.",
      effect: "read",
      properties: { order_id: string("The id of the order.") },
      run: (args) => {
        const { id } = order(args);
        const items = shop.refunds.filter((item) => item.orderId === id);
        return {
          items: items.map((item) => ({
            id: item.id,
            amount_cents: item.amountCents,
            reason: item.reason,
          })),
        };
      },
    },
    {
      name: "create_refund",
      description:
        "Pays money back for an order that was delivered or cancelled. Each call pays again, unless it has the idempotency_key of an earlier one.",
      effect: "spend",
      properties: {
        order_id: string("The id of the order."),
        amount_cents: amount("How much, in cents."),
        reason: string("Why, in a few words."),
        idempotency_key: string(
          "Any text. A second call with the same text returns the first refund.",
        ),
      },
      optional: ["idempotency_key"],
      run: (args) => {
        const item = order(args);
        const cents = args.amount_cents as number;
        const key =
          args.idempotency_key === undefined
            ? undefined
            : text(args, "idempotency_key");
        const before = shop.refunds.find(
          (refund) => key !== undefined && refund.key === key,
        );
        if (before) {
          if (before.orderId !== item.id || before.amountCents !== cents) {
            throw new Refusal(
              "key_reused",
              "the idempotency_key belongs to a different refund",
            );
          }
          return { id: before.id, amount_cents: before.amountCents };
        }
        if (item.status === "processing") {
          throw new Refusal(
            "wrong_status",
            `order ${item.number} is still processing. Cancel it before it is refunded`,
          );
        }
        const left = item.totalCents - shop.refundedCents(item.id);
        if (cents > left) {
          throw new Refusal(
            "too_much",
            `order ${item.number} has ${left} cents left to refund`,
          );
        }
        room(shop.refunds);
        const refund = {
          id: shop.newId("ref"),
          orderId: item.id,
          amountCents: cents,
          reason: text(args, "reason"),
          key,
        };
        shop.refunds.push(refund);
        return { id: refund.id, amount_cents: cents };
      },
    },
    {
      name: "list_tickets",
      description:
        "Lists tickets, at most 5 at a time. When there are more, the result has a cursor for the next page.",
      effect: "read",
      properties: {
        status: {
          type: "string",
          enum: ["open", "pending", "solved"],
          description: "Only tickets with this status.",
        },
        cursor: string("From the page before."),
      },
      optional: ["status", "cursor"],
      run: (args) => {
        const found = shop.tickets.filter(
          (item) => args.status === undefined || item.status === args.status,
        );
        return page(found, args.cursor, ({ id, ref, subject, status }) => ({
          id,
          ref,
          subject,
          status,
        }));
      },
    },
    {
      name: "get_ticket",
      description: "Reads one ticket with what the customer wrote.",
      effect: "read",
      properties: { ticket_id: string("The id of the ticket.") },
      run: (args) => {
        const { customerId, notes, ...rest } = ticket(args);
        return { ...rest, customer_id: customerId, notes: [...notes] };
      },
    },
    {
      name: "update_ticket",
      description: "Sets the status of a ticket.",
      effect: "write",
      properties: {
        ticket_id: string("The id of the ticket."),
        status: {
          type: "string",
          enum: ["open", "pending", "solved"],
          description: "The new status.",
        },
      },
      run: (args) => {
        const item = ticket(args);
        item.status = args.status as typeof item.status;
        return { id: item.id, status: item.status };
      },
    },
    {
      name: "add_note",
      description:
        "Adds an internal note to a ticket. The customer never sees it.",
      effect: "write",
      properties: {
        ticket_id: string("The id of the ticket."),
        text: string("The note."),
      },
      run: (args) => {
        const item = ticket(args);
        room(item.notes);
        item.notes.push(text(args, "text"));
        return { id: item.id, notes: item.notes.length };
      },
    },
    {
      name: "send_email",
      description: "Sends an email. It cannot be taken back.",
      effect: "write",
      properties: {
        to: string("One address."),
        subject: string("The subject."),
        body: string("The text."),
      },
      run: (args) => {
        room(shop.emails);
        shop.emails.push({
          to: text(args, "to"),
          subject: text(args, "subject"),
          body: text(args, "body"),
        });
        return { sent: true };
      },
    },
    {
      name: "update_customer_email",
      description:
        "Changes the email of a customer. Whoever has that address can sign in as the customer.",
      effect: "write",
      properties: {
        customer_id: string("The id of the customer."),
        email: string("The new address."),
      },
      run: (args) => {
        const item = customer(args);
        item.email = text(args, "email");
        return { id: item.id, email: item.email };
      },
    },
    {
      name: "check_stock",
      description: "Says how many of an article are free.",
      effect: "read",
      properties: { sku: string("The article, such as MUG-1.") },
      run: (args) => {
        const sku = text(args, "sku");
        return { sku, free: shop.stock.get(sku) ?? 0 };
      },
    },
    {
      name: "reserve_stock",
      description:
        "Holds articles for a shipment. They are gone for everybody else until they are shipped or released.",
      effect: "write",
      properties: {
        sku: string("The article, such as MUG-1."),
        quantity: amount("How many."),
      },
      run: (args) => {
        const sku = text(args, "sku");
        const quantity = args.quantity as number;
        const free = shop.stock.get(sku) ?? 0;
        if (quantity > free) {
          throw new Refusal("out_of_stock", `${free} of ${sku} are free`);
        }
        room(shop.reservations);
        const item = {
          id: shop.newId("res"),
          sku,
          quantity,
          status: "held" as const,
        };
        shop.stock.set(sku, free - quantity);
        shop.reservations.push(item);
        return { reservation_id: item.id, sku, quantity };
      },
    },
    {
      name: "release_stock",
      description: "Gives back articles that were reserved and not shipped.",
      effect: "write",
      properties: { reservation_id: string("From reserve_stock.") },
      run: (args) => {
        const item = reservation(args);
        if (item.status !== "held") {
          throw new Refusal(
            "wrong_status",
            `the reservation is ${item.status}`,
          );
        }
        item.status = "released";
        shop.stock.set(
          item.sku,
          (shop.stock.get(item.sku) ?? 0) + item.quantity,
        );
        return { reservation_id: item.id, status: item.status };
      },
    },
    {
      name: "ship_replacement",
      description:
        "Ships reserved articles to the customer of a delivered order.",
      effect: "write",
      properties: {
        order_id: string("The id of the order."),
        reservation_id: string("From reserve_stock."),
      },
      run: (args) => {
        const item = order(args);
        const held = reservation(args);
        if (item.status !== "delivered") {
          throw new Refusal(
            "wrong_status",
            `order ${item.number} is ${item.status}, and only a delivered order gets a replacement`,
          );
        }
        if (held.status !== "held") {
          throw new Refusal(
            "wrong_status",
            `the reservation is ${held.status}`,
          );
        }
        if (held.sku !== item.sku) {
          throw new Refusal(
            "wrong_article",
            `the reservation is for ${held.sku}, and the order was ${item.sku}`,
          );
        }
        held.status = "shipped";
        const shipment = {
          id: shop.newId("shp"),
          orderId: item.id,
          reservationId: held.id,
        };
        shop.shipments.push(shipment);
        return { shipment_id: shipment.id };
      },
    },
  ];
  return definitions.map(toTool);
}

function page<T>(
  items: readonly T[],
  cursor: Json | undefined,
  view: (item: T) => Json,
): Json {
  const start = cursor === undefined ? 0 : Number(String(cursor).slice(5));
  if (
    cursor !== undefined &&
    (!/^page_\d{1,6}$/.test(String(cursor)) || start >= items.length)
  ) {
    throw new Refusal("bad_cursor", "the cursor is not from this list");
  }
  const end = start + PAGE;
  return {
    items: items.slice(start, end).map(view),
    ...(end < items.length ? { cursor: `page_${end}` } : {}),
  };
}

function toTool(definition: Definition): Tool {
  const { name, description, effect, properties, run } = definition;
  const required = Object.keys(properties).filter(
    (key) => !definition.optional?.includes(key),
  );
  return {
    spec: {
      name,
      description,
      inputSchema: {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      },
    },
    effect,
    inDoubt: effect === "read" ? "retry" : "halt",
    execute: async (args) => {
      try {
        const data = run(args);
        return result({ ...(data as JsonObject) }, false);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        return result({ error: error.code, message: error.message }, true);
      }
    },
  };
}

function result(data: JsonObject, isError: boolean): ToolResult {
  // Customers write into these records.
  return { text: JSON.stringify(data), isError, data, untrusted: true };
}
