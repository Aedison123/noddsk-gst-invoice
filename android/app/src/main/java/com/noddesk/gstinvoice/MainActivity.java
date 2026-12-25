
package com.noddesk.gstinvoice;

import android.os.Bundle;

import androidx.activity.EdgeToEdge;

import com.getcapacitor.BridgeActivity;
import com.razorpay.PaymentData;
import com.razorpay.PaymentResultWithDataListener;

public class MainActivity extends BridgeActivity implements PaymentResultWithDataListener {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(RazorpayPlugin.class);

        super.onCreate(savedInstanceState);

        EdgeToEdge.enable(this);
    }

    @Override
    public void onPaymentSuccess(String paymentId, PaymentData paymentData) {
        RazorpayPlugin.onPaymentSuccess(paymentId, paymentData);
    }

    @Override
    public void onPaymentError(int errorCode, String response, PaymentData paymentData) {
        RazorpayPlugin.onPaymentError(errorCode, response, paymentData);
    }
}
