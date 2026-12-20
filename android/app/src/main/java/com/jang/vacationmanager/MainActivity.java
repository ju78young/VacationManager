package com.jang.vacationmanager;
import android.app.*;
import android.content.*;
import android.net.Uri;
import android.os.Bundle;
import android.os.Build;
import android.Manifest;
import android.content.pm.PackageManager;
import android.view.*;
import android.webkit.*;
import android.widget.*;
public class MainActivity extends Activity {
    WebView web; SharedPreferences prefs; ValueCallback<Uri[]> fileCb;
    @Override protected void onCreate(Bundle b){
        super.onCreate(b);
        prefs=getSharedPreferences("vacation",MODE_PRIVATE);
        web=new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.addJavascriptInterface(new NotifyBridge(), "VacationNotify");
        web.setWebChromeClient(new WebChromeClient(){
            @Override public boolean onShowFileChooser(WebView w,ValueCallback<Uri[]> cb,FileChooserParams p){
                fileCb=cb; startActivityForResult(p.createIntent(),7); return true; }
        });
        web.setWebViewClient(new WebViewClient(){
            @Override public void onReceivedError(WebView w,WebResourceRequest r,WebResourceError e){
                if(r.isForMainFrame()) showSetup("서버에 연결할 수 없습니다.\n주소가 맞는지 확인해 주세요.");
            }
        });
        setContentView(web);
        String url=prefs.getString("server","");
        if(url.isEmpty()) showSetup("연차관리 접속 주소를 입력해 주세요.\n예: https://vacation-manager.계정.workers.dev");
        else web.loadUrl(url);
    }
    // 담당자 폰 알림: 웹 화면이 제출 알림을 받으면 폰 알림으로 띄운다 (앱을 열어 둔 상태)
    class NotifyBridge {
        @JavascriptInterface public void requestPermission(){
            runOnUiThread(() -> {
                if(Build.VERSION.SDK_INT>=33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED)
                    requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 9);
            });
        }
        @JavascriptInterface public void show(String title, String body){
            runOnUiThread(() -> {
                NotificationManager nm=(NotificationManager)getSystemService(NOTIFICATION_SERVICE);
                if(Build.VERSION.SDK_INT>=26)
                    nm.createNotificationChannel(new NotificationChannel("vacation","연차 신청 알림",NotificationManager.IMPORTANCE_HIGH));
                Notification n=new Notification.Builder(MainActivity.this,"vacation")
                    .setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setContentTitle(title).setContentText(body)
                    .setStyle(new Notification.BigTextStyle().bigText(body))
                    .setAutoCancel(true).build();
                nm.notify((int)(System.currentTimeMillis()%100000), n);
            });
        }
    }
    void showSetup(String msg){
        EditText et=new EditText(this); et.setHint("https://vacation-manager.계정.workers.dev");
        et.setText(prefs.getString("server",""));
        new AlertDialog.Builder(this).setTitle("서버 주소 설정").setMessage(msg).setView(et)
          .setPositiveButton("연결", (d,w)->{
              String u=et.getText().toString().trim();
              if(!u.startsWith("http")) u="http://"+u;
              if(!u.contains(":")) u=u+":8793";
              // 포트 없이 IP만 넣은 경우 보정
              prefs.edit().putString("server",u).apply(); web.loadUrl(u);
          }).setNegativeButton("취소",null).show();
    }
    @Override public boolean onKeyDown(int code,KeyEvent e){
        if(code==KeyEvent.KEYCODE_BACK && web.canGoBack()){web.goBack();return true;}
        return super.onKeyDown(code,e);
    }
    @Override public boolean onCreateOptionsMenu(Menu m){m.add(0,1,0,"서버 주소 설정");return true;}
    @Override public boolean onOptionsItemSelected(MenuItem i){
        if(i.getItemId()==1){showSetup("연차관리 접속 주소를 입력해 주세요.");return true;}
        return super.onOptionsItemSelected(i);
    }
    @Override protected void onActivityResult(int req,int res,Intent data){
        super.onActivityResult(req,res,data);
        if(req==7&&fileCb!=null){
            fileCb.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(res,data)); fileCb=null;
        }
    }
}
