import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { SifaloPay } from '../utils/sifaloPay';
import { PaymentStatus, SubscriptionPlan } from '@prisma/client';
import { PLAN_LIMITS, SubscriptionService } from '../services/subscriptionService';

const SIFALO_GATEWAYS = ['waafi', 'edahab', 'evc', 'pbwallet'] as const;
type SifaloGateway = (typeof SIFALO_GATEWAYS)[number];

const isSifaloGateway = (value: string): value is SifaloGateway =>
  (SIFALO_GATEWAYS as readonly string[]).includes(value);

const paymentCode = (value: string | number | undefined) => String(value ?? '');

export class SubscriptionController {
  /**
   * Initiate a subscription payment via SifaloPay.
   */
  static async initiatePayment(req: any, res: Response) {
    try {
      const { plan, interval, phone, gateway } = req.body;
      const businessId = req.user.activeBusinessId;

      if (!businessId) {
        return res.status(400).json({ error: 'No active business selected' });
      }

      if (!plan || !interval || !gateway) {
        return res.status(400).json({ error: 'plan, interval, and gateway are required' });
      }

      const normalizedPlan = String(plan).trim().toUpperCase();
      if (!Object.values(SubscriptionPlan).includes(normalizedPlan as SubscriptionPlan) || normalizedPlan === SubscriptionPlan.FREE) {
        return res.status(400).json({ error: 'Select a valid paid subscription plan' });
      }

      const normalizedInterval = String(interval).toLowerCase();
      if (normalizedInterval !== 'monthly' && normalizedInterval !== 'yearly') {
        return res.status(400).json({ error: 'interval must be monthly or yearly' });
      }

      const normalizedGateway = String(gateway).trim().toLowerCase();
      if (!isSifaloGateway(normalizedGateway)) {
        return res.status(400).json({ error: 'Unsupported payment gateway' });
      }

      const account = String(phone || '').replace(/[^0-9]/g, '');
        if (account.length < 7 || account.length > 15) {
          return res.status(400).json({ error: 'Enter a valid mobile wallet phone number' });
        }
      // The server owns pricing so callers cannot activate a paid plan for a
      // manipulated amount. The UI receives the same values from /usage.
      const planLimits = PLAN_LIMITS[normalizedPlan];
      const amount = normalizedInterval === 'yearly' ? planLimits.priceYearly : planLimits.priceMonthly;
      const subscriptionEnd = new Date();
      subscriptionEnd.setDate(subscriptionEnd.getDate() + (normalizedInterval === 'yearly' ? 365 : 30));

      // 1. Create a PENDING subscription record
      const subscription = await prisma.subscription.create({
        data: {
          businessId,
          plan: normalizedPlan as SubscriptionPlan,
          amount,
          status: 'INACTIVE',
          paymentStatus: PaymentStatus.PENDING,
          paymentGateway: normalizedGateway.toUpperCase(),
          startDate: new Date(),
          endDate: subscriptionEnd,
        }
      });

      // 2. Trigger SifaloPay
      try {
        const sifaloResponse = await SifaloPay.initiatePayment({
          account,
          gateway: normalizedGateway,
          amount: amount.toString(),
          currency: 'USD',
          order_id: subscription.id
        });

        // Update with transaction ID if provided
        await prisma.subscription.update({
          where: { id: subscription.id },
          data: { sifaloTransactionId: sifaloResponse.sid }
        });

        const code = paymentCode(sifaloResponse.code);
        if (code === '601') {
          // Immediate success (unlikely for push, but possible)
          await SubscriptionController.finalizeSubscription(subscription.id, businessId);
          return res.json({ status: 'SUCCESS', message: 'Payment successful', subscriptionId: subscription.id });
        }

        if (code === '603' && sifaloResponse.sid) {
          return res.json({ 
            status: 'PENDING', 
            message: 'Push notification sent. Please approve on your phone.', 
            subscriptionId: subscription.id 
          });
        }

        // Other codes indicate failure
        await prisma.subscription.update({
          where: { id: subscription.id },
          data: { paymentStatus: PaymentStatus.FAILED }
        });
        return res.status(400).json({ status: 'FAILED', message: sifaloResponse.response || 'Payment could not be initiated' });

      } catch (payError: any) {
        console.error('SifaloPay Error:', payError);
        await prisma.subscription.update({
          where: { id: subscription.id },
          data: { paymentStatus: PaymentStatus.FAILED }
        });
        const errorMessage = payError.response?.data?.message || payError.message;
        return res.status(502).json({ error: 'Payment gateway error', message: errorMessage });
      }

    } catch (error: any) {
      console.error('Subscription Initiation Error:', error);
      res.status(500).json({ error: 'Internal server error', message: error.message });
    }
  }

  /**
   * Verify the status of a pending subscription payment.
   */
  static async verifyStatus(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const subscription = await prisma.subscription.findUnique({
        where: { id: id as string },
        include: { business: true }
      });

      if (!subscription) {
        return res.status(404).json({ error: 'Subscription not found' });
      }

      if (subscription.businessId !== (req as any).user?.activeBusinessId) {
        return res.status(404).json({ error: 'Subscription not found' });
      }

      if (subscription.paymentStatus !== PaymentStatus.PENDING) {
        return res.json({ status: subscription.paymentStatus, subscription });
      }

      // Check SifaloPay status
      if (!subscription.sifaloTransactionId) {
        return res.status(409).json({ error: 'Payment transaction reference is missing' });
      }

      const verifyRes = await SifaloPay.verifyPayment(subscription.sifaloTransactionId);
      const status = String(verifyRes.status || '').toLowerCase();
      const code = paymentCode(verifyRes.code);

      if (status === 'success' || code === '601') {
        await SubscriptionController.finalizeSubscription(subscription.id, subscription.businessId);
        return res.json({ status: 'SUCCESS', message: 'Payment verified successfully' });
      }

      if (status === 'failure' || code === '600' || code === '604') {
        await prisma.subscription.update({
          where: { id: subscription.id },
          data: { paymentStatus: PaymentStatus.FAILED }
        });
        return res.json({ status: 'FAILED', message: 'Payment failed' });
      }

      return res.json({ status: 'PENDING', message: 'Still waiting for approval' });

    } catch (error: any) {
      console.error('Verify Status Error:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  }

  /**
   * Helper to activate business subscription.
   */
  private static async finalizeSubscription(subscriptionId: string, businessId: string) {
    await prisma.$transaction(async tx => {
      const existing = await tx.subscription.findFirst({ where: { id: subscriptionId, businessId } });
      if (!existing) throw new Error('Subscription not found');
      if (existing.paymentStatus === PaymentStatus.SUCCESS && existing.status === 'ACTIVE') return;
      const duration = existing.endDate.getTime() - existing.startDate.getTime();
      const startDate = new Date();
      const endDate = new Date(startDate.getTime() + duration);
      await tx.subscription.updateMany({ where: { businessId, status: 'ACTIVE' }, data: { status: 'INACTIVE' } });
      await tx.subscription.update({ where: { id: subscriptionId }, data: { paymentStatus: PaymentStatus.SUCCESS, status: 'ACTIVE', startDate, endDate } });
      await tx.business.update({ where: { id: businessId }, data: { subscriptionStatus: 'ACTIVE', subscriptionExpiry: endDate } });
    });
  }

  /**
   * Get current subscription status for a business.
   */
  static async getStatus(req: any, res: Response) {
    try {
      const businessId = req.user?.activeBusinessId;
      if (!businessId) return res.status(400).json({ error: 'No active business' });

      const business = await prisma.business.findUnique({
        where: { id: businessId },
        include: {
          subscriptions: {
            orderBy: { createdAt: 'desc' },
            take: 1
          }
        }
      });

      res.json(business);
    } catch (error) {
      res.status(500).json({ error: 'Internal server error' });
    }
  }

  /**
   * Get real-time usage metrics and plan limits.
   */
  static async getUsage(req: any, res: Response) {
    try {
      const businessId = req.user?.activeBusinessId;
      if (!businessId) return res.status(400).json({ error: 'No active business' });

      const usageData = await SubscriptionService.getUsage(businessId);
      res.json(usageData);
    } catch (error: any) {
      console.error('Get usage error:', error);
      res.status(500).json({ error: 'Internal server error', details: error.message });
    }
  }

  /**
   * The payment that was started but never confirmed.
   *
   * The app calls this so it can finish confirming a payment it started
   * before — otherwise the business paid for a plan the server never
   * switched on, and kept storing its records on the phone.
   */
  static async getPending(req: any, res: Response) {
    try {
      const businessId = req.user?.activeBusinessId;
      if (!businessId) return res.status(400).json({ error: 'No active business' });
      const pending = await SubscriptionService.getPendingSubscription(businessId);
      res.json(pending);
    } catch (error: any) {
      console.error('Get pending subscription error:', error);
      res.status(500).json({ error: 'Internal server error', details: error.message });
    }
  }

  /**
   * Change plan or switch to Free/Business/Pro directly.
   */
  static async changePlan(req: any, res: Response) {
    try {
      const businessId = req.user?.activeBusinessId;
      if (!businessId) return res.status(400).json({ error: 'No active business' });

      if (String(req.body.plan).toUpperCase() !== 'FREE') return res.status(400).json({ error: 'Paid plans require a verified payment. Use the payment checkout.' });
      await prisma.$transaction(async tx => {
        await tx.subscription.updateMany({ where: { businessId, status: 'ACTIVE' }, data: { status: 'INACTIVE' } });
        await tx.business.update({ where: { id: businessId }, data: { subscriptionStatus: 'ACTIVE', subscriptionExpiry: null } });
      });
      res.json({ message: 'Switched to Free. Business data is stored on this device.' });
    } catch (error: any) {
      console.error('Change plan error:', error);
      res.status(500).json({ error: 'Internal server error', details: error.message });
    }
  }
}
