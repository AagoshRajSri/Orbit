package com.orbit.messages;

import android.content.Context;
import android.view.Gravity;
import android.view.View;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

final class NativeBrand {
    private NativeBrand() {}

    static View create(Context context) {
        float density = context.getResources().getDisplayMetrics().density;
        int size = Math.round(48 * density);
        LinearLayout row = new LinearLayout(context);
        row.setGravity(Gravity.CENTER_VERTICAL);
        ImageView mark = new ImageView(context);
        mark.setImageDrawable(context.getApplicationInfo().loadIcon(context.getPackageManager()));
        mark.setScaleType(ImageView.ScaleType.FIT_CENTER);
        mark.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(mark, new LinearLayout.LayoutParams(size, size));
        TextView name = new TextView(context);
        name.setText("Orbit");
        name.setTextSize(26);
        name.setPadding(Math.round(12 * density), 0, 0, 0);
        row.addView(name);
        return row;
    }
}
