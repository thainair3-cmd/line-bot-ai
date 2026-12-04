// 1:1 chat: conversation memory + order cart. Group chats do not use this module.
import { askCustomerInfo, askGeminiChat, type ChatAction } from "./gemini";
import { ruleBasedAction } from "./order-parse";
import { getFaq } from "./sheet";
import { getProducts } from "./products";
import {
  appendHistory,
  formatHistory,
  loadCart,
  loadCheckout,
  loadCustomer,
  loadHistory,
  saveCart,
  saveCheckout,
  saveCustomer,
  type HistoryEntry,
} from "./memory";
import type { Product } from "./match";
import { adminDeps, queueQuoteRequest } from "./admin-redis";
import { sendDraftToAdminGroup, type PushMessage } from "./admin";
import { isStaff, staffDeps } from "./staff-redis";
import { STAFF_REPLY, addStaffItems, handleStaffRegistration, handleStaffText, showStaffDraft, staffNotUnderstood } from "./staff";
import {
  continueCheckout,
  isEditCustomer,
  isQuoteTrigger,
  needsExtraction,
  readCustomerInfo,
  startCheckout,
  startEditCustomer,
  type CheckoutState,
  type CheckoutStep,
  type Customer,
  type QuoteRequest,
} from "./checkout";
import {
  CLEAR_RE,
  addItems,
  cartSubtotalSatang,
  choosePending,
  emptyCart,
  formatPendingQuestion,
  formatPriceReply,
  formatSummary,
  parseChoice,
  parseRemoveLines,
  removeItems,
  setItems,
  type Cart,
  type CartResult,
} from "./cart-ops";
import { formatQuantity } from "./pricing";
import { CHAT_GEMINI_DEADLINE_MS, DEFAULT_REPLY, LINE_TEXT_MAX_LENGTH } from "./constants";

const PRODUCTS_UNAVAILABLE =
  "ขออภัยค่ะ ตอนนี้ระบบรายการสินค้าขัดข้องชั่วคราว เดี๋ยวแอดมินช่วยทำใบเสนอราคาให้นะคะ 🙏";

const formatCartForPrompt = (cart: Cart) =>
  cart.lines.map((l, i) => `${i + 1}. ${l.name} × ${formatQuantity(l.quantity)}${l.unit ? ` ${l.unit}` : ""}`).join("\n");

/** Summary (if anything is in the cart), then notes and the "which one?" question. */
function cartReply(r: CartResult, alwaysShowSummary: boolean): string[] {
  const messages: string[] = [];
  if (alwaysShowSummary || (r.changed && r.cart.lines.length > 0)) messages.push(formatSummary(r.cart));
  const extra = [...r.notes, formatPendingQuestion(r.cart)].filter((s): s is string => Boolean(s));
  if (extra.length) messages.push(extra.join("\n\n"));
  if (messages.length === 0) messages.push(formatSummary(r.cart));
  return messages.map((m) => m.slice(0, LINE_TEXT_MAX_LENGTH));
}

const QUOTE_SAVE_FAILED =
  'ขออภัยค่ะ ระบบบันทึกคำขอขัดข้องชั่วคราว รบกวนพิมพ์ "ยืนยัน" อีกครั้งนะคะ 🙏';

type ChatResult = { messages: PushMessage[]; save: () => Promise<void> };

/**
 * Quote checkout (stage 2). Returns null when the message is not part of it, so the normal
 * chat flow handles it (FAQ, orders...) and the cart and checkout state stay as they are.
 */
async function handleCheckout(
  userId: string,
  text: string,
  cart: Cart,
  state: CheckoutState | null,
  customer: Customer | null,
  deadline: () => number,
): Promise<{ messages: string[]; afterReply: () => Promise<void> } | null> {
  let step: CheckoutStep | null = null;
  if (isEditCustomer(text)) {
    step = startEditCustomer(customer);
  } else if (state && !(state.stage === "collecting" && isQuoteTrigger(text))) {
    let extracted = {};
    if (needsExtraction(state, text)) {
      // Gemini reads the details; if it fails, the rule-based reader takes over.
      const allowBareNoPhone = state.stage === "collecting" && state.draft.phone == null;
      extracted = await readCustomerInfo(text, allowBareNoPhone, (t) => askCustomerInfo(t, state.draft, deadline()));
    }
    step = continueCheckout(state, text, extracted, { cart, customer, userId });
  } else if (isQuoteTrigger(text)) {
    step = startCheckout(cart, customer);
  }
  if (!step || step.passThrough) return null;

  // The quote request must be stored before we tell the customer it was received.
  let queued: QuoteRequest | null = null;
  if (step.quote) {
    queued = await queueQuoteRequest(step.quote);
    if (!queued) return { messages: [QUOTE_SAVE_FAILED], afterReply: async () => {} };
    console.log("QUOTE_REQUESTED", {
      requestId: queued.requestId,
      itemCount: queued.items.length,
      subtotal: queued.subtotal,
    });
  }
  if (step.saveCustomer && (await saveCustomer(userId, step.saveCustomer.customer))) {
    console.log("CUSTOMER_SAVED", { isNew: step.saveCustomer.isNew });
  }

  const finalStep = step;
  return {
    messages: step.messages.map((m) => m.slice(0, LINE_TEXT_MAX_LENGTH)),
    afterReply: async () => {
      const tasks: Promise<unknown>[] = [];
      if (finalStep.state !== undefined) tasks.push(saveCheckout(userId, finalStep.state));
      if (finalStep.clearCart) tasks.push(saveCart(userId, emptyCart()));
      // Send the new request to the admin group (if none is set it just waits in the queue).
      if (queued) {
        const req = queued;
        tasks.push(
          sendDraftToAdminGroup(req, adminDeps()).catch((err) =>
            console.error("ADMIN_ERROR", { op: "sendDraft", message: err instanceof Error ? err.message : String(err) }),
          ),
        );
      }
      await Promise.all(tasks);
    },
  };
}

/**
 * Staff mode: drafts and commands first; anything else is a general question answered as usual,
 * without touching the draft. Staff never use the customer cart or send requests to the admin group.
 */
async function handleStaffChat(
  userId: string,
  text: string,
  faq: string | null,
  history: HistoryEntry[],
  productsPromise: Promise<Product[] | null>,
  budget: () => number,
): Promise<ChatResult> {
  const noSave = async () => {};
  const deps = staffDeps(budget);
  const handled = await handleStaffText(userId, text, deps);
  if (handled) return { messages: handled, save: noSave };

  let action = await askGeminiChat(faq ?? "(ไม่มีข้อมูล)", formatHistory(history), "", text, budget());
  if (!action || (action.action === "answer" && action.reply === DEFAULT_REPLY)) {
    const products = await productsPromise;
    action = (products && ruleBasedAction(text, products)) || action;
  }
  if (action?.action === "add") {
    return { messages: (await addStaffItems(userId, text, action.items, deps)) ?? [STAFF_REPLY.noDraft], save: noSave };
  }
  if (action?.action === "view") return { messages: (await showStaffDraft(userId, deps)) ?? [STAFF_REPLY.noDraft], save: noSave };
  if (action && (action.action === "set" || action.action === "remove" || action.action === "clear")) {
    return { messages: [STAFF_REPLY.useCommands], save: noSave };
  }
  let reply: string = DEFAULT_REPLY;
  if (action?.action === "answer") reply = action.reply;
  else if (action?.action === "price") {
    const products = await productsPromise;
    reply = products ? formatPriceReply(action.items, products).slice(0, LINE_TEXT_MAX_LENGTH) : PRODUCTS_UNAVAILABLE;
  }
  // Staff are not handed over to staff: with a draft open, say so and repeat the open question.
  if (reply === DEFAULT_REPLY) {
    const draftReply = await staffNotUnderstood(userId, deps);
    if (draftReply) {
      console.log("STAFF_NOT_UNDERSTOOD", { geminiAction: action?.action ?? "none" });
      return { messages: draftReply, save: noSave };
    }
  }
  return {
    messages: [reply],
    save: () => appendHistory(userId, [{ role: "user", text }, { role: "bot", text: reply }]),
  };
}

/**
 * Handles one 1:1 text message and returns the reply messages (1–2 texts).
 * Redis failures are logged as MEMORY_ERROR and the bot continues without memory/cart.
 */
export async function handleChat(userId: string, text: string): Promise<ChatResult> {
  const startedAt = Date.now();
  const geminiBudget = () => CHAT_GEMINI_DEADLINE_MS - (Date.now() - startedAt);
  // Start the product fetch now so it runs alongside Gemini; it is only awaited for orders.
  const productsPromise = getProducts();
  const registration = await handleStaffRegistration(userId, text, staffDeps(geminiBudget));
  if (registration) return { messages: registration, save: async () => {} }; // the code is never stored in history

  const [staff, faq, history, storedCart, checkoutState, customer] = await Promise.all([
    isStaff(userId),
    getFaq(),
    loadHistory(userId),
    loadCart(userId),
    loadCheckout(userId),
    loadCustomer(userId),
  ]);
  if (staff) return handleStaffChat(userId, text, faq, history, productsPromise, geminiBudget);
  const cart = storedCart ?? emptyCart();

  const checkout = await handleCheckout(userId, text, cart, checkoutState, customer, geminiBudget);
  if (checkout) {
    return {
      messages: checkout.messages,
      save: async () => {
        await Promise.all([
          checkout.afterReply(),
          appendHistory(userId, [
            { role: "user", text },
            { role: "bot", text: checkout.messages.join("\n") },
          ]),
        ]);
      },
    };
  }

  let result: CartResult | null = null;
  let messages: string[] = [];
  let alwaysShowSummary = false;

  const choice = cart.pending.length > 0 ? parseChoice(text) : null;
  const removeLines = parseRemoveLines(text);

  if (choice !== null) {
    result = choosePending(cart, choice);
  } else if (CLEAR_RE.test(text)) {
    result = { cart: emptyCart(), notes: ["ล้างตะกร้าเรียบร้อยแล้วค่ะ"], changed: cart.lines.length > 0 || cart.pending.length > 0 };
  } else if (removeLines) {
    result = removeItems(cart, removeLines, []);
    alwaysShowSummary = true;
  } else {
    const budgetMs = geminiBudget();
    let action: ChatAction | null = await askGeminiChat(
      faq ?? "(ไม่มีข้อมูล)",
      formatHistory(history),
      formatCartForPrompt(cart),
      text,
      budgetMs,
    );

    // Gemini failed, returned unparseable output, or handed over to staff: if the message names
    // products we can match (with quantities, or a price question), handle it without AI.
    if (!action || (action.action === "answer" && action.reply === DEFAULT_REPLY)) {
      const products = await productsPromise;
      const rule = products ? ruleBasedAction(text, products) : null;
      if (rule) {
        console.log("INTENT", { source: "rules", action: rule.action, itemCount: rule.items.length, parseOk: true });
        action = rule;
      }
    }
    action ??= { action: "answer", reply: DEFAULT_REPLY };

    if (action.action === "answer") {
      messages = [action.reply];
    } else if (action.action === "clear") {
      result = { cart: emptyCart(), notes: ["ล้างตะกร้าเรียบร้อยแล้วค่ะ"], changed: cart.lines.length > 0 || cart.pending.length > 0 };
    } else if (action.action === "view") {
      result = { cart, notes: [], changed: false };
      alwaysShowSummary = true;
    } else if (action.action === "remove") {
      result = removeItems(
        cart,
        action.items.flatMap((i) => (i.line ? [i.line] : [])),
        action.items.flatMap((i) => (!i.line && i.query ? [i.query] : [])),
      );
      alwaysShowSummary = true;
    } else if (action.action === "price") {
      // Unit price only; nothing is added to the cart.
      const { items } = action;
      const products = await productsPromise;
      messages = [products ? formatPriceReply(items, products).slice(0, LINE_TEXT_MAX_LENGTH) : PRODUCTS_UNAVAILABLE];
    } else if (action.action === "add" || action.action === "set") {
      const { action: mode, items } = action;
      const products = await productsPromise;
      if (!products) {
        messages = [PRODUCTS_UNAVAILABLE];
      } else {
        result = mode === "add" ? addItems(cart, items, products) : setItems(cart, items, products);
      }
    }
  }

  if (result) messages = cartReply(result, alwaysShowSummary);
  const finalMessages = messages;

  const cartToSave = result && (result.changed || JSON.stringify(result.cart.pending) !== JSON.stringify(cart.pending)) ? result.cart : null;

  // Saving happens after the reply is sent (the caller awaits it before returning 200).
  const save = async () => {
    const tasks: Promise<unknown>[] = [
      appendHistory(userId, [
        { role: "user", text },
        { role: "bot", text: finalMessages.join("\n") },
      ]),
    ];
    if (cartToSave) {
      tasks.push(
        saveCart(userId, cartToSave).then((ok) => {
          if (ok) {
            console.log("CART_UPDATED", {
              itemCount: cartToSave.lines.length,
              subtotal: cartSubtotalSatang(cartToSave) / 100,
            });
          }
        }),
      );
    }
    await Promise.all(tasks);
  };

  return { messages: finalMessages, save };
}
