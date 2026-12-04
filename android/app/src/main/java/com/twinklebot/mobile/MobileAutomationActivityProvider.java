package com.twinklebot.mobile;

import android.Manifest;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;

/** Receives progress from the authorized desktop ADB shell when the app is in the background. */
public final class MobileAutomationActivityProvider extends ContentProvider {
    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Bundle call(String method, String arg, Bundle extras) {
        Context context = getContext();
        if (context == null) return null;
        // ContentProvider.call does not enforce the manifest read/write permissions itself.
        context.enforceCallingPermission(Manifest.permission.DUMP, "Mobile automation requires ADB shell permission");
        if (!"activity".equals(method)) return null;
        Bundle response = new Bundle();
        response.putBoolean("accepted", true);
        response.putBoolean("displayed", MobileAutomationActivityReceiver.apply(context, arg));
        return response;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        throw new UnsupportedOperationException();
    }

    @Override
    public String getType(Uri uri) {
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException();
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException();
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException();
    }
}
