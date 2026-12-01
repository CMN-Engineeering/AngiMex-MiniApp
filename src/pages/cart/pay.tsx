import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { events, EventName, CheckoutSDK } from "zmp-sdk/apis";
import { useAtom, useAtomValue, useSetAtom } from "jotai";

import { loadable } from "jotai/utils";
import {
  cartState,
  cartNoteState,
  cartTotalState,
  deliveryModeState,
  orderNumState,
  refreshProductsState,
  refreshOrdersState,
  selectedStationState,
  shippingFeeState,
  shippingAddressState,
  userInfoState,
} from "@/state";
import { formatPrice, formatShippingAddress } from "@/utils/format";
import { SHIPPING_DISTANCE_LIMIT_MESSAGE } from "@/utils/shipping";
import { Button, Modal } from "zmp-ui";
import toast from "react-hot-toast";
import { useNavigate } from "react-router-dom";
import { createQrUrl, downloadQr, getCurrentUserId } from "@/utils/backend";

const ZALO_CHECKOUT_SECRET_KEY = ""
const NEW_ORDER_CODE_URL = "https://cmnes.com:4488/new_order_code";
const GET_MAC_URL = "https://cmnes.com:4488/get_mac";
const CHECKOUT_ORDER_LINK_URL = "https://cmnes.com:4488/checkout_order_link";
const ORDER_WAIT_FOR_PAYING = "https://cmnes.com:4488/order_paying";
const ORDER_PENDING_BANK_URL = "https://cmnes.com:4488/order_pending_bank";
const ORDER_COD = "https://cmnes.com:4488/order_cod";
const ORDER_CONFIRM_URL = "https://cmnes.com:4488/order_confirm";
const CONFIRM_CHECKOUT_PAYMENT_URL = "https://cmnes.com:4488/confirm_checkout_payment";
const ORDER_CONFIRM_POLL_INTERVAL_MS = 3000;
const ORDER_SAVE_TIMEOUT_MS = 30000;

function fetchOrderSave(url: string, options: RequestInit) {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error("order_save_timed_out")),
      ORDER_SAVE_TIMEOUT_MS
    );
  });

  return Promise.race([fetch(url, options), timeout]).finally(() => {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  });
}

// This runtime-only value is cleared when the app is closed or reloaded.
let activeOrderCode: string | null = null;
let activeOrderCodeRequest: Promise<string> | null = null;
let selectedPaymentMethod: "qr" | "cod" = "qr";
let selectedPaymentMethodName = "Chuyển khoản ngân hàng";
type CheckoutOrderSnapshot = {
  order_code: string;
  amount: number;
  order_amount: number;
  shipping_fee: number;
  total_amount: number;
  shipping_address: string;
  location_latitude: number | null;
  location_longitude: number | null;
  receiver_name: string;
  phone_number: string;
  note: string;
  user_id: string;
  order: Record<string, number>;
};
let activeCheckoutOrderId: string | null = null;
let activeCheckoutPaymentMethod: "qr" | "cod" = "qr";
let activeCheckoutOrderSnapshot: CheckoutOrderSnapshot | null = null;
let activeCheckoutOrderLink: Promise<void> | null = null;

// These statuses are expected while a bank payment is still being processed.
const SILENT_PAYMENT_ERROR_CODES = new Set([
  "order_not_found",
  "payment_pending",
  "payment_status_unavailable",
]);

const PAYMENT_ERROR_MESSAGES: Record<string, string> = {
  wrong_payment_amount:
    "Số tiền chuyển khoản không đúng. Vui lòng kiểm tra lại và chuyển khoản đúng số tiền.",
};

function normalizeErrorCode(code?: string) {
  return code?.trim().toLowerCase().replace(/[\s-]+/g, "_") ?? "";
}

function getPaymentErrorMessage(code?: string) {
  if (!code) {
    return "Xác nhận thanh toán thất bại. Vui lòng thử lại.";
  }
  return (
    PAYMENT_ERROR_MESSAGES[normalizeErrorCode(code)] ??
    `Xác nhận thanh toán thất bại (mã lỗi: ${code}).`
  );
}

function reserveOrderCode(userID: string) {
  if (activeOrderCode) {
    return Promise.resolve(activeOrderCode);
  }

  if (!activeOrderCodeRequest) {
    const request = (async () => {
      const codeUrl = new URL(NEW_ORDER_CODE_URL);
      codeUrl.searchParams.set("user_id", userID);
      const codeResponse = await fetch(codeUrl.toString());
      const codeData = await codeResponse.json();
      if (!codeResponse.ok || !codeData.success || !codeData.order_code) {
        throw new Error(codeData.error_code ?? "new_order_code_failed");
      }

      const reservedCode: string = codeData.order_code;
      activeOrderCode = reservedCode;
      return reservedCode;
    })();
    activeOrderCodeRequest = request.then(
      (code) => {
        activeOrderCodeRequest = null;
        return code;
      },
      (error) => {
        activeOrderCodeRequest = null;
        throw error;
      }
    );
  }

  return activeOrderCodeRequest;
}

export default function Pay() {
  const { totalAmount: subtotal } = useAtomValue(cartTotalState);
  const [cart, setCart] = useAtom(cartState);
  const [, setNote] = useAtom(cartNoteState);
  const note = useAtomValue(cartNoteState);
  const [orderNum, setOrderNum] = useAtom(orderNumState);
  const refreshProducts = useSetAtom(refreshProductsState);
  const [orderCode, setOrderCode] = useState<string | null>(activeOrderCode);
  const refreshOrders = useSetAtom(refreshOrdersState);
  const navigate = useNavigate();
  const orderCreationInProgressRef = useRef(false);
  const [paying, setPaying] = useState(false);
  const [checkingCheckoutPayment, setCheckingCheckoutPayment] = useState(false);
  const [reserving, setReserving] = useState(false);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [paymentMethod, setPaymentMethod] =
    useState<"qr" | "cod">(selectedPaymentMethod);
  const [paymentMethodName, setPaymentMethodName] = useState(
    selectedPaymentMethodName
  );
  const currentOrderCodeRef = useRef<string | null>(activeOrderCode);
  const lastErrorCodeRef = useRef<string | undefined>(undefined);
  const finalizedOrderCodeRef = useRef<string | null>(null);
  const savingCodOrderRef = useRef(false);
  const savingBankOrderRef = useRef(false);

  const deliveryMode = useAtomValue(deliveryModeState);
  const shippingAddress = useAtomValue(shippingAddressState);
  const selectedStation = useAtomValue(
    useMemo(() => loadable(selectedStationState), [])
  );
  const userInfo = useAtomValue(useMemo(() => loadable(userInfoState), []));
  const shippingFeeResult = useAtomValue(
    useMemo(() => loadable(shippingFeeState), [])
  );
  const shippingFeeData =
    shippingFeeResult.state === "hasData" ? shippingFeeResult.data : null;
  const shippingFee = shippingFeeData?.fee ?? null;
  const shippingFeeUnavailableMessage =
    shippingFeeData?.errorCode === "distance_over_limit"
      ? SHIPPING_DISTANCE_LIMIT_MESSAGE
      : shippingFeeResult.state === "hasError"
      ? "Không thể tính phí vận chuyển. Vui lòng thử lại."
      : shippingFeeResult.state === "loading"
      ? "Vui lòng chờ tính phí vận chuyển."
      : "Vui lòng nhập địa chỉ giao hàng để tính phí vận chuyển.";
  const totalAmount = subtotal + (shippingFee ?? 0);

  const shippingAddressText =
    deliveryMode === "shipping"
      ? shippingAddress
        ? formatShippingAddress(shippingAddress)
        : ""
      : selectedStation.state === "hasData"
      ? `${selectedStation.data.name} - ${selectedStation.data.address}`
      : "";

  const receiverName =
    deliveryMode === "shipping"
      ? shippingAddress?.name ?? ""
      : userInfo.state === "hasData"
      ? userInfo.data?.name ?? ""
      : "";

  const phoneNumber =
    deliveryMode === "shipping"
      ? shippingAddress?.phone ?? ""
      : userInfo.state === "hasData"
      ? userInfo.data?.phone ?? ""
      : "";

  const setOrdertoWaitforPaying = async () => {
    if (reserving || paying) return;

    if (shippingFee === null) {
      toast.error(shippingFeeUnavailableMessage);
      return;
    }

    if (
      !receiverName.trim() ||
      !/^0\d{9}$/.test(phoneNumber.trim()) ||
      !shippingAddressText.trim()
    ) {
      toast.error(
        "Vui lòng kiểm tra tên, số điện thoại và địa chỉ giao hàng trước khi gửi.",
        { duration: 5000 }
      );
      return;
    }

    setReserving(true);
    try {
      const orderBreakdown: Record<string, number> = {};
      for (const item of cart) {
        orderBreakdown[item.product.name] =
          (orderBreakdown[item.product.name] ?? 0) + item.quantity;
      }
      const userID = await getCurrentUserId();

      const newOrderCode = await reserveOrderCode(userID);
      currentOrderCodeRef.current = newOrderCode;
      setOrderCode(newOrderCode);

      const url = new URL(ORDER_WAIT_FOR_PAYING);
      url.searchParams.set("order_code", newOrderCode);
      url.searchParams.set("order_state", "pending");
      url.searchParams.set("amount", String(totalAmount));
      url.searchParams.set("order_amount", String(subtotal));
      url.searchParams.set("shipping_fee", String(shippingFee));
      url.searchParams.set("total_amount", String(totalAmount));
      url.searchParams.set("shipping_address", shippingAddressText);
      if (shippingAddress?.location) {
        url.searchParams.set(
          "location_latitude",
          String(shippingAddress.location.lat)
        );
        url.searchParams.set(
          "location_longitude",
          String(shippingAddress.location.lng)
        );
      }
      url.searchParams.set("receiver_name", receiverName);
      url.searchParams.set("phone_number", phoneNumber);
      url.searchParams.set("note", note.slice(0, 100));
      url.searchParams.set("user_id", userID);
      url.searchParams.set("order", JSON.stringify(orderBreakdown));

      console.log("Putting order into database:", newOrderCode);
      const response = await fetch(url.toString());
      const data = await response.json();

      if (data.success) {
        console.log(`Successfully put order ${newOrderCode} to wait for paying`);
        showQR();
      }
    } catch (error) {
      console.warn("Failed to push order to pending:", error);
      // toast.error("Không thể tạo mã đơn hàng. Vui lòng thử lại.");
    } finally {
      setReserving(false);
    }
  };

  const handleSelectPaymentMethod = () => {
    CheckoutSDK.selectPaymentMethod({
      channels: [
        { method: "BANK" },
        { method: "COD" },
      ],
      success: (data) => {
        const { method, displayName } = data;
        if (method === "COD") {
          selectedPaymentMethod = "cod";
          selectedPaymentMethodName =
            displayName || "Thanh toán khi nhận hàng (COD)";
          setPaymentMethod("cod");
          setPaymentMethodName(selectedPaymentMethodName);
        } else {
          selectedPaymentMethod = "qr";
          selectedPaymentMethodName = displayName || "Chuyển khoản ngân hàng";
          setPaymentMethod("qr");
          setPaymentMethodName(selectedPaymentMethodName);
        }
      },
      fail: (err) => {
        console.log("Select payment method cancelled or failed:", err);
      },
    });
  };

  const getMac = async (body: any) => {
    try {
      const url = new URL(GET_MAC_URL);
      url.searchParams.set("body", JSON.stringify(body));
      
      const response = await fetch(url.toString());
      if (!response.ok) throw new Error("Failed to fetch MAC");
      
      const data = await response.json(); 
      return data.mac; 
    } catch (error) {
      console.error("Error getting MAC:", error);
      // toast.error("Lấy mã giao dịch thất bại.");
      return null;
    }
  }

  const releaseOrderCreation = () => {
    orderCreationInProgressRef.current = false;
    setReserving(false);
  };

  const createOrder = async () => {
    if (
      orderCreationInProgressRef.current ||
      reserving ||
      paying ||
      checkingCheckoutPayment
    ) {
      return;
    }
    if (shippingFee === null) {
      toast.error(shippingFeeUnavailableMessage);
      return;
    }
    if (
      !cart.length ||
      !Number.isFinite(totalAmount) ||
      totalAmount <= 0 ||
      !receiverName.trim() ||
      !/^0\d{9}$/.test(phoneNumber.trim()) ||
      !shippingAddressText.trim()
    ) {
      toast.error(
        "Vui lòng kiểm tra sản phẩm, tổng tiền, tên, số điện thoại và địa chỉ giao hàng trước khi gửi.",
        { duration: 5000 }
      );
      return;
    }

    orderCreationInProgressRef.current = true;
    setReserving(true);

    let currentOrderCode = currentOrderCodeRef.current;

    try {
      if (!currentOrderCode) {
        const userID = await getCurrentUserId();
        currentOrderCode = await reserveOrderCode(userID);
      }
      currentOrderCodeRef.current = currentOrderCode;
      setOrderCode(currentOrderCode);
      activeCheckoutPaymentMethod = paymentMethod;
      activeCheckoutOrderLink = null;

      const userID = await getCurrentUserId();
      const orderBreakdown: Record<string, number> = {};
      for (const item of cart) {
        orderBreakdown[item.product.name] =
          (orderBreakdown[item.product.name] ?? 0) + item.quantity;
      }

      const orderSnapshot = {
        order_code: currentOrderCode,
        amount: totalAmount,
        order_amount: subtotal,
        shipping_fee: shippingFee,
        total_amount: totalAmount,
        shipping_address: shippingAddressText,
        location_latitude: shippingAddress?.location?.lat ?? null,
        location_longitude: shippingAddress?.location?.lng ?? null,
        receiver_name: receiverName,
        phone_number: phoneNumber,
        note: note.slice(0, 100),
        user_id: userID,
        order: orderBreakdown,
      };
      activeCheckoutOrderSnapshot = orderSnapshot;
      activeCheckoutOrderId = null;

      const items = cart.map((cartItem) => ({
        id: String(cartItem.product.id),
        amount: cartItem.product.price * cartItem.quantity,
      }));

      const body = {
        desc: `Thanh toán đơn hàng ${currentOrderCode}`,
        item: items,
        amount: totalAmount,
        method: JSON.stringify({
          id: paymentMethod === "cod" ? "COD" : "BANK",
          isCustom: false,
        }),
      };

      const mac = await getMac(body);
      if (!mac) return;

      await CheckoutSDK.createOrder({
        desc: body.desc,
        item: body.item,
        amount: body.amount,
        method: body.method,
        mac: String(mac),
        success: async (data) => {
          try {
            activeCheckoutOrderId = String(data.orderId);
            if (paymentMethod === "qr") {
              return;
            }

            const linkOrder = fetchOrderSave(CHECKOUT_ORDER_LINK_URL, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                order_code: currentOrderCode,
                checkout_order_id: data.orderId,
                method: paymentMethod === "cod" ? "COD" : "BANK",
              }),
            }).then(async (linkResponse) => {
              const linkData = await linkResponse.json();
              if (!linkResponse.ok || !linkData.success) {
                throw new Error(
                  linkData.error ?? "checkout_order_link_failed"
                );
              }
            });
            activeCheckoutOrderLink = linkOrder;
            await linkOrder;
            console.log("Tạo đơn hàng trên Zalo thành công", data);
            setCheckingCheckoutPayment(true);
          } catch (error) {
            console.error("Failed to finish Checkout order setup:", error);
            toast.error("Không thể tạo đơn hàng. Vui lòng thử lại.");
          }
        },
        fail: (err) => {
          console.log("Checkout order was cancelled or failed:", err);
          releaseOrderCreation();
        },
      });
    } catch (error) {
      console.error("Failed to create Checkout SDK order:", error);
      // toast.error("Không thể tạo đơn hàng. Vui lòng thử lại.");
    } finally {
      releaseOrderCreation();
    }
  };

  const showQR = () => {
    lastErrorCodeRef.current = undefined;
    setPaying(true);
  };

  const requestCloseQR = () => {
    setConfirmingClose(true);
  };

  const closeQR = () => {
    setConfirmingClose(false);
    setPaying(false);
    setCart([]);
    setNote("");
    activeOrderCode = null;
    currentOrderCodeRef.current = null;
    setOrderCode(null);
    activeCheckoutOrderId = null;
    activeCheckoutOrderLink = null;
    activeCheckoutOrderSnapshot = null;
    activeCheckoutPaymentMethod = "qr";
    refreshOrders();
    navigate("/orders/waiting for payment", { viewTransition: true });
  };

  const downloadQR = async () => {
    if (!orderCode) return;

    try {
      await downloadQr(totalAmount, orderCode);
    } catch (error) {
      console.warn("Failed to download QR:", error);
      // toast.error("Không thể tải mã QR. Vui lòng thử lại.");
    }
  };

  const finalizeSuccessfulOrder = useCallback(
    (
      orderState: "cod" | "confirmed",
      completedOrderCode = currentOrderCodeRef.current
    ) => {
      if (
        completedOrderCode &&
        finalizedOrderCodeRef.current === completedOrderCode
      ) {
        return;
      }
      if (completedOrderCode) {
        finalizedOrderCodeRef.current = completedOrderCode;
      }

      activeOrderCode = null;
      currentOrderCodeRef.current = null;
      setOrderCode(null);
      activeCheckoutOrderId = null;
      activeCheckoutOrderLink = null;
      activeCheckoutOrderSnapshot = null;
      activeCheckoutPaymentMethod = "qr";
      setCart([]);
      setNote("");
      setOrderNum((currentOrderNum) => currentOrderNum + 1);
      refreshProducts();
      refreshOrders();

      if (orderState === "cod") {
        toast.success("Đặt hàng thành công. Cảm ơn bạn đã mua hàng!", {
          icon: "🎉",
          duration: 3000,
        });
        navigate("/orders/cod", { viewTransition: true });
        
      } else {
        toast.success("Xác nhận thanh toán thành công. Cảm ơn bạn đã mua hàng!", {
          icon: "🎉",
          duration: 10000,
        });
        navigate("/orders/confirmed", { viewTransition: true });
      }
    },
    [navigate, refreshOrders, refreshProducts, setCart, setNote, setOrderNum]
  );

  const handlePaymentDone = useCallback(async (data: unknown) => {
    if (
      typeof data !== "string" &&
      (typeof data !== "object" || data === null || Array.isArray(data))
    ) {
      setCheckingCheckoutPayment(false);
      releaseOrderCreation();
      // toast.error("Không nhận được thông tin giao dịch từ Checkout.");
      return;
    }

    try {
      const result = await CheckoutSDK.checkTransaction({
        data: data as string | Record<string, string | null | undefined>,
      });
      console.log("Got resulte code : ", result);
      const saveAndDisplayCodOrder = async () => {
        const completedOrderCode = currentOrderCodeRef.current;
        const checkoutOrderId = activeCheckoutOrderId;
        if (!completedOrderCode) {
          setCheckingCheckoutPayment(false);
          releaseOrderCreation();
          return;
        }
        if (!checkoutOrderId) {
          setCheckingCheckoutPayment(false);
          releaseOrderCreation();
          toast.error("Không tìm thấy thông tin đơn hàng. Vui lòng thử lại.");
          return;
        }
        if (savingCodOrderRef.current) return;

        savingCodOrderRef.current = true;
        try {
          if (activeCheckoutOrderLink) {
            await activeCheckoutOrderLink;
          }
          const orderSnapshot = activeCheckoutOrderSnapshot;
          if (!orderSnapshot || orderSnapshot.order_code !== completedOrderCode) {
            throw new Error("cod_order_snapshot_not_found");
          }
          const response = await fetchOrderSave(ORDER_COD, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...orderSnapshot,
              checkout_order_id: checkoutOrderId,
            }),
          });
          const savedOrder = await response.json();
          if (!response.ok || !savedOrder.success) {
            throw new Error(savedOrder.error_code ?? "cod_order_save_failed");
          }

          setPaying(false);
          setCheckingCheckoutPayment(false);
          finalizeSuccessfulOrder("cod", completedOrderCode);
        } catch (error) {
          console.error("Failed to save confirmed COD order:", error);
          setCheckingCheckoutPayment(false);
          toast.error("Không thể lưu đơn COD đã xác nhận. Vui lòng thử lại.");
        } finally {
          savingCodOrderRef.current = false;
          releaseOrderCreation();
        }
      };

      const saveAndDisplayBankOrder = async (confirmPayment: boolean) => {
        const completedOrderCode = currentOrderCodeRef.current;
        const orderSnapshot = activeCheckoutOrderSnapshot;
        if (
          !completedOrderCode ||
          !orderSnapshot ||
          orderSnapshot.order_code !== completedOrderCode ||
          !activeCheckoutOrderId
        ) {
          setCheckingCheckoutPayment(false);
          releaseOrderCreation();
          if (completedOrderCode) {
            toast.error("Không tìm thấy thông tin đơn hàng. Vui lòng thử lại.");
          }
          return;
        }
        if (savingBankOrderRef.current) return;

        savingBankOrderRef.current = true;
        try {
          let paymentPending = false;
          const linkResponse = await fetchOrderSave(CHECKOUT_ORDER_LINK_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              order_code: completedOrderCode,
              checkout_order_id: activeCheckoutOrderId,
              method: "BANK",
            }),
          });
          const linkData = await linkResponse.json();
          if (!linkResponse.ok || !linkData.success) {
            throw new Error(
              linkData.error ?? "checkout_order_link_failed"
            );
          }

          const response = await fetchOrderSave(ORDER_PENDING_BANK_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(orderSnapshot),
          });
          const savedOrder = await response.json();
          if (!response.ok || !savedOrder.success) {
            throw new Error(
              savedOrder.error_code ?? "pending_bank_save_failed"
            );
          }

          if (confirmPayment) {
            const confirmationResponse = await fetchOrderSave(
              CONFIRM_CHECKOUT_PAYMENT_URL,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  order_code: completedOrderCode,
                  checkout_order_id: activeCheckoutOrderId,
                  user_id: orderSnapshot.user_id,
                }),
              }
            );
            const confirmation = await confirmationResponse.json();
            if (!confirmationResponse.ok || !confirmation.success) {
              if (confirmation.error_code === "payment_pending") {
                paymentPending = true;
              } else {
                throw new Error(
                  confirmation.error_code ?? "checkout_confirmation_failed"
                );
              }
            }
          }

          if (confirmPayment && !paymentPending) {
            setCheckingCheckoutPayment(false);
            finalizeSuccessfulOrder("confirmed", completedOrderCode);
            return;
          }

          setCheckingCheckoutPayment(false);
          activeOrderCode = null;
          currentOrderCodeRef.current = null;
          setOrderCode(null);
          activeCheckoutOrderId = null;
          activeCheckoutOrderLink = null;
          activeCheckoutOrderSnapshot = null;
          activeCheckoutPaymentMethod = "qr";
          setCart([]);
          setNote("");
          setOrderNum((currentOrderNum) => currentOrderNum + 1);
          refreshProducts();
          refreshOrders();
          navigate("/orders/waiting for payment", { viewTransition: true });
        } catch (error) {
          console.error("Failed to save or confirm Bank order:", error);
          setCheckingCheckoutPayment(false);
          toast.error("Không thể xác nhận thanh toán chuyển khoản. Vui lòng thử lại.");
        } finally {
          savingBankOrderRef.current = false;
          releaseOrderCreation();
        }
      };

      switch (result.resultCode) {
        case 1:
          if (activeCheckoutPaymentMethod === "cod") {
            await saveAndDisplayCodOrder();
          } else {
            setCheckingCheckoutPayment(true);
            await saveAndDisplayBankOrder(true);
          }
          break;
        case 0:
          if (activeCheckoutPaymentMethod === "cod") {
            await saveAndDisplayCodOrder();
          } else {
            setCheckingCheckoutPayment(true);
            await saveAndDisplayBankOrder(false);
          }
          break;
        case -1:
          setCheckingCheckoutPayment(false);
          releaseOrderCreation();
          // toast.error("Thanh toán thất bại. Vui lòng thử lại.");
          break;
        case -2:
          setCheckingCheckoutPayment(false);
          releaseOrderCreation();
          break;
        default:
          setCheckingCheckoutPayment(false);
          releaseOrderCreation();
          console.error("Checkout transaction is invalid:", result);
          // toast.error(result.msg || "Đã xảy ra lỗi, vui lòng thử lại sau.");
          break;
      }
    } catch (error) {
      console.warn("Failed to check Checkout transaction:", error);
      setCheckingCheckoutPayment(false);
      releaseOrderCreation();
      // toast.error("Không thể kiểm tra giao dịch. Đang chờ hệ thống xác nhận.");
    }
  }, [
    finalizeSuccessfulOrder,
  ]);

  useEffect(() => {
    events.on(EventName.PaymentDone, handlePaymentDone);
    return () => {
      events.off(EventName.PaymentDone, handlePaymentDone);
    };
  }, [handlePaymentDone]);

  // Vẫn giữ cơ chế polling phòng trường hợp dùng ảnh QR code rời (không qua CheckoutSDK)
  useEffect(() => {
    if (!paying && !checkingCheckoutPayment) return;

    let cancelled = false;

    const checkPayment = async () => {
      if (cancelled) return;

      try {
        const url = new URL(ORDER_CONFIRM_URL);
        if (!orderCode) return;
        url.searchParams.set("order_code", orderCode);
        const response = await fetch(url.toString());
        const data = await response.json();

        if (cancelled) return;

        if (data.success) {
          cancelled = true;
          setPaying(false);
          setCheckingCheckoutPayment(false);
          finalizeSuccessfulOrder("confirmed");
        } else {
          const errorCode: string | undefined = data.error_code ?? data.error;
          if (errorCode !== lastErrorCodeRef.current) {
            lastErrorCodeRef.current = errorCode;
            if (errorCode && !SILENT_PAYMENT_ERROR_CODES.has(normalizeErrorCode(errorCode))) {
              toast.error(getPaymentErrorMessage(errorCode));
            }
          }
        }
      } catch (error) {
        console.warn("Failed to confirm order:", error);
      }
    };

    checkPayment();
    const intervalId = setInterval(checkPayment, ORDER_CONFIRM_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, [
    paying,
    checkingCheckoutPayment,
    orderCode,
    orderNum,
    setCart,
    setNote,
    setOrderNum,
    refreshOrders,
    navigate,
  ]);

  return (
    <>
      <div
        style={{
          display: "flex",
          fontSize: "20px",
          padding: "10px",
        }}
      >
        <span>Tổng thanh toán</span>
        <span
          style={{
            marginLeft: "auto",
            fontWeight: "650",
            color: "#235d2f",
          }}
        >
          {formatPrice(totalAmount)}
        </span>
      </div>

      <div className="px-4 py-3 flex items-center justify-between">
        <div>
          <div className="text-sm text-subtitle">Hình thức thanh toán</div>
          <div className="font-medium text-base">{paymentMethodName}</div>
        </div>
        <Button
          size="small"
          variant="secondary"
          onClick={handleSelectPaymentMethod}
          disabled={reserving || paying || checkingCheckoutPayment}
        >
          Thay đổi
        </Button>
      </div>

      <div className="px-4 py-3">
        <Button
          className="w-full"
          onClick={() => void createOrder()}
          disabled={paying || reserving || checkingCheckoutPayment}
        >
          Xác nhận đặt hàng
        </Button>
      </div>

      {checkingCheckoutPayment && (
        <div
          className="fixed inset-x-0 top-0 z-40 flex items-center justify-center bg-black/50 p-4"
          style={{ bottom: "calc(76px + env(safe-area-inset-bottom))" }}
          role="status"
          aria-live="polite"
        >
          <div className="flex w-full max-w-sm flex-col items-center rounded-lg bg-section p-6 text-center shadow-lg">
            <div
              className="mb-4 h-10 w-10 animate-spin rounded-full border-4 border-primary border-t-transparent"
              aria-hidden="true"
            />
            <div className="text-lg font-semibold">Đang kiểm tra thanh toán</div>
            <div className="mt-2 text-sm text-subtitle">
              Vui lòng chờ trong giây lát. Bạn vẫn có thể mở tab Đơn hàng để xem trạng thái.
            </div>
          </div>
        </div>
      )}

      {paying && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          role="presentation"
          onClick={requestCloseQR}
        >
          <div
            className="relative w-full max-w-sm rounded-lg bg-section p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Mã QR thanh toán"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="absolute right-3 top-2 text-2xl leading-none text-subtitle"
              aria-label="Đóng mã QR"
              onClick={requestCloseQR}
            >
              &times;
            </button>
            <img
              src={orderCode ? createQrUrl(totalAmount, orderCode) : undefined}
              alt="Mã QR thanh toán SePay"
            />
            <div className="text-2xl font-bold text-center">
              {formatPrice(totalAmount)}
            </div>
            <Button
              style={{ width: "100%" }}
              className="text-l font-bold text-center"
              onClick={downloadQR}
            >
              Tải mã QR xuống
            </Button>
          </div>
        </div>
      )}

      <Modal
        visible={confirmingClose}
        title="Đóng mã QR"
        description="Đơn hàng chưa thanh toán sẽ tự động xóa sau 24h. Tiếp tục đóng mã và lưu đơn hàng?"
        onClose={() => setConfirmingClose(false)}
        actions={[
          {
            text: "Hủy",
            close: true,
            onClick: () => setConfirmingClose(false),
          },
          {
            text: "Đóng mã QR",
            danger: true,
            onClick: closeQR,
          },
        ]}
      />
    </>
  );
}