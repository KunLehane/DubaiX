<?php
/** Plugin Name: Dubai Xtra paid submissions */
defined('ABSPATH') || exit;

function dx_require_paid_submission() {
    $expected = defined('DX_CMS_TOKEN') ? DX_CMS_TOKEN : '';
    $provided = $_SERVER['HTTP_X_DX_SUBMISSION'] ?? '';
    if (strlen($expected) < 32 || !hash_equals($expected, $provided)) {
        wp_die('Please use the paid listing form on dubaixtra.com.', 'Payment required', ['response' => 403]);
    }
}
add_action('admin_post_dx_submit_listing', 'dx_require_paid_submission', 1);
add_action('admin_post_nopriv_dx_submit_listing', 'dx_require_paid_submission', 1);
