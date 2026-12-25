
package com.noddesk.gstinvoice;

import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.razorpay.Checkout;
import com.razorpay.PaymentData;

import org.json.JSONObject;

@CapacitorPlugin(name = "RazorpayPlugin")
public class RazorpayPlugin extends Plugin {

    private static RazorpayPlugin instance;
    private PluginCall pendingCall;

    @Override
    public void load() {
        instance = this;
        Checkout.preload(getContext());
    }

    @PluginMethod
    public void startPayment(PluginCall call) {
        if (pendingCall != null) {
            call.reject("A payment is already in progress.");
            return;
        }

        String key = call.getString("key");

        if (key == null || key.trim().isEmpty()) {
            call.reject("Razorpay Key ID is missing.");
            return;
        }

        try {
            JSONObject options = new JSONObject(call.getData().toString());
            options.remove("key");

            Checkout checkout = new Checkout();
            checkout.setKeyID(key);

            pendingCall = call;

            getActivity().runOnUiThread(() -> {
                try {
                    checkout.open(getActivity(), options);
                } catch (Exception e) {
                    pendingCall = null;
                    call.reject("Unable to open Razorpay: " + e.getMessage());
                }
            });

        } catch (Exception e) {
            pendingCall = null;
            call.reject("Payment initialization failed: " + e.getMessage());
        }
    }

    public static void onPaymentSuccess(String paymentId, PaymentData paymentData) {
        if (instance == null) return;

        instance.getActivity().runOnUiThread(() -> {
            PluginCall call = instance.pendingCall;
            instance.pendingCall = null;

            if (call == null) return;

            JSObject result = new JSObject();
            result.put("razorpay_payment_id", paymentId);

            try {
                JSONObject data = paymentData.getData();

                if (data != null) {
                    result.put("razorpay_order_id",
                            data.optString("razorpay_order_id"));
                    result.put("razorpay_signature",
                            data.optString("razorpay_signature"));
                }
            } catch (Exception e) {
                Log.e("RazorpayPlugin", "Unable to read payment data", e);
            }

            call.resolve(result);
        });
    }

    public static void onPaymentError(int errorCode, String response,
                                      PaymentData paymentData) {
        if (instance == null) return;

        instance.getActivity().runOnUiThread(() -> {
            PluginCall call = instance.pendingCall;
            instance.pendingCall = null;

            if (call != null) {
                call.reject("Razorpay payment failed (" + errorCode + "): " + response);
            }
        });
    }
}
