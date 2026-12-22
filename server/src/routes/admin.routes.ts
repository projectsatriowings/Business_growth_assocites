import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  Role,
  BgaStatus,
  EnquiryStatus,
  QuotationStatus,
  WorkOrderStatus,
  PaymentStatus,
  ProjectStatus,
  ServiceCategoryType,
  CommissionApproval,
  CommissionPayout,
} from '@prisma/client';
import { prisma } from '../prisma';
import { authenticateJWT, authorizeRoles, AuthRequest, logAudit, createNotification, invalidateUserCache } from '../middleware/auth';
import { appCache } from '../utils/cache';
import { validateBankUtr } from '../utils/utrValidator';
import { verifySmtpConnection, sendEmail, sendKycStatusEmail, sendPasswordResetEmail, ADMIN_ALERT_EMAIL } from '../utils/mailer';
import { hydrateQuotationVersions } from '../utils/quotationVersion';
import { getClientActivityTimeline } from '../utils/activityTimeline';
import { createZipBuffer } from '../utils/zip';

const router = Router();
router.use(authenticateJWT);
router.use(authorizeRoles(Role.ADMIN));

// 1. Dashboard Analytics (Optimized with concurrent Promise.all & isolated in-memory cache)
router.get('/dashboard-stats', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cached = appCache.get('admin:dashboard-stats');
    if (cached) {
      res.json(cached);
      return;
    }

    const now = new Date();
    const months: { label: string; yearMonth: string; start: Date; end: Date }[] = [];
    for (let i = 5; i >= 0; i--) {
      const start = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const end = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
      const label = start.toLocaleString('en-US', { month: 'short' });
      months.push({ label, yearMonth: `${label} ${start.getFullYear()}`, start, end });
    }
    const sixMonthsAgo = months[0].start;

    const [
      totalBgas,
      activeBgas,
      pendingBgaApprovals,
      totalClients,
      totalEnquiries,
      approvedEnquiries,
      pendingEnquiries,
      totalQuotations,
      totalWorkOrders,
      totalProjects,
      activeProjects,
      completedProjects,
      verifiedPayments,
      totalCommissions,
      paidCommissions,
      pendingCommissions,
      pendingQuotations,
      delayedQuotations,
      pendingQuotationApprovals,
      acceptedQuotations,
      pendingAdvancePayments,
      paymentsVerifiedCount,
      pendingTechnicalHandovers,
      sixMonthPayments,
      sixMonthClients,
      sixMonthBgas,
      workOrdersByCategory,
      allActiveBgas,
    ] = await Promise.all([
      prisma.user.count({ where: { role: Role.BGA } }),
      prisma.user.count({ where: { role: Role.BGA, status: BgaStatus.ACTIVE } }),
      prisma.user.count({
        where: { role: Role.BGA, status: { in: [BgaStatus.SUBMITTED, BgaStatus.UNDER_REVIEW, BgaStatus.VERIFICATION_PENDING] } },
      }),
      prisma.client.count(),
      prisma.enquiry.count(),
      prisma.enquiry.count({ where: { status: EnquiryStatus.APPROVED } }),
      prisma.enquiry.count({ where: { status: EnquiryStatus.SUBMITTED } }),
      prisma.quotation.count(),
      prisma.workOrder.count(),
      prisma.technicalProject.count(),
      prisma.technicalProject.count({
        where: { status: { in: [ProjectStatus.READY_TO_START, ProjectStatus.IN_PROGRESS, ProjectStatus.UNDER_REVIEW, ProjectStatus.CORRECTION_REQUIRED] } },
      }),
      prisma.technicalProject.count({ where: { status: ProjectStatus.COMPLETED } }),
      prisma.payment.aggregate({
        where: { status: PaymentStatus.VERIFIED },
        _sum: { amount: true },
      }),
      prisma.commission.aggregate({
        _sum: { calculatedCommission: true },
      }),
      prisma.commission.aggregate({
        where: { payoutStatus: CommissionPayout.PROCESSED },
        _sum: { calculatedCommission: true },
      }),
      prisma.commission.aggregate({
        where: { payoutStatus: { not: CommissionPayout.PROCESSED } },
        _sum: { calculatedCommission: true },
      }),
      prisma.quotation.count({
        where: { status: { in: [QuotationStatus.REQUESTED, QuotationStatus.REVISION_REQUESTED] } },
      }),
      prisma.quotation.count({
        where: {
          status: { in: [QuotationStatus.REQUESTED, QuotationStatus.REVISION_REQUESTED] },
          reminderCount: { gt: 0 },
        },
      }),
      prisma.quotation.count({
        where: {
          OR: [
            { status: QuotationStatus.PENDING_ADMIN_APPROVAL },
            { adminApprovalStatus: 'PENDING', preparedById: { not: null } },
          ],
        },
      }),
      prisma.quotation.count({
        where: { status: QuotationStatus.ACCEPTED },
      }),
      prisma.workOrder.count({
        where: { status: WorkOrderStatus.PENDING_ADVANCE, advanceVerified: false },
      }),
      prisma.payment.count({
        where: { status: PaymentStatus.VERIFIED },
      }),
      prisma.workOrder.count({
        where: { advanceVerified: true, handoverApproved: false },
      }),
      // 6-month trends
      prisma.payment.findMany({
        where: { createdAt: { gte: sixMonthsAgo }, status: PaymentStatus.VERIFIED },
        select: { amount: true, createdAt: true },
      }),
      prisma.client.findMany({
        where: { createdAt: { gte: sixMonthsAgo } },
        select: { createdAt: true },
      }),
      prisma.user.findMany({
        where: { role: Role.BGA, createdAt: { gte: sixMonthsAgo } },
        select: { createdAt: true },
      }),
      // Revenue by Category
      prisma.workOrder.groupBy({
        by: ['serviceCategory'],
        _sum: { totalValue: true, advancePaid: true },
        _count: { id: true },
      }),
      // Top performing BGAs
      prisma.user.findMany({
        where: { role: Role.BGA, status: BgaStatus.ACTIVE },
        select: {
          id: true,
          name: true,
          email: true,
          _count: {
            select: {
              clients: true,
              enquiries: true,
              quotations: { where: { status: QuotationStatus.ACCEPTED } },
              workOrders: { where: { project: { status: ProjectStatus.COMPLETED } } },
            },
          },
        },
      }),
    ]);

    // Monthly revenue and growth trends
    const monthlyTrends = months.map((m) => {
      const revenue = sixMonthPayments
        .filter((p) => p.createdAt >= m.start && p.createdAt < m.end)
        .reduce((sum, p) => sum + p.amount, 0);
      const newClients = sixMonthClients.filter((c) => c.createdAt >= m.start && c.createdAt < m.end).length;
      const newBgas = sixMonthBgas.filter((b) => b.createdAt >= m.start && b.createdAt < m.end).length;
      return {
        month: m.label,
        yearMonth: m.yearMonth,
        revenue,
        newClients,
        newBgas,
      };
    });

    // Service category revenue share
    const totalRev = verifiedPayments._sum.amount || 1;
    const serviceRevenueShare = workOrdersByCategory.map((c) => ({
      category: c.serviceCategory,
      totalValue: c._sum.totalValue || 0,
      advancePaid: c._sum.advancePaid || 0,
      projectsCount: c._count.id,
      percentage: Math.round(((c._sum.totalValue || 0) / (totalRev || 1)) * 100),
    }));

    // Top performing BGAs
    const topPerformingBgas = allActiveBgas
      .map((b) => {
        const clients = b._count.clients;
        const acceptedQuotes = b._count.quotations;
        const completedProjects = b._count.workOrders;
        const enquiries = b._count.enquiries;
        const points = acceptedQuotes * 30 + completedProjects * 40 + clients * 15 + enquiries * 5;
        return {
          id: b.id,
          name: b.name,
          email: b.email,
          clientsCount: clients,
          acceptedQuotesCount: acceptedQuotes,
          completedProjectsCount: completedProjects,
          enquiriesCount: enquiries,
          points,
        };
      })
      .sort((a, b) => b.points - a.points || b.clientsCount - a.clientsCount)
      .slice(0, 5)
      .map((b, idx) => ({
        ...b,
        rank: idx + 1,
        tier: idx === 0 ? 'Top Enterprise Producer' : idx <= 2 ? 'Gold Partner' : 'Silver Partner',
      }));

    const result = {
      bgas: { total: totalBgas, active: activeBgas, pendingApprovals: pendingBgaApprovals },
      clients: { total: totalClients },
      enquiries: { total: totalEnquiries, approved: approvedEnquiries, pending: pendingEnquiries },
      quotations: { total: totalQuotations, pendingApprovals: pendingQuotationApprovals },
      workOrders: { total: totalWorkOrders },
      projects: { total: totalProjects, active: activeProjects, completed: completedProjects },
      technical: { total: totalProjects, active: activeProjects, completed: completedProjects },
      finance: {
        totalVerifiedRevenue: verifiedPayments._sum.amount || 0,
        totalCommissions: totalCommissions._sum.calculatedCommission || 0,
        paidCommissions: paidCommissions._sum.calculatedCommission || 0,
        pendingCommissions: pendingCommissions._sum.calculatedCommission || 0,
      },
      workflow: {
        pendingClientApprovals: pendingEnquiries,
        approvedEnquiries,
        pendingQuotations,
        delayedQuotations,
        pendingQuotationApprovals,
        acceptedQuotations,
        pendingAdvancePayments,
        paymentsVerified: paymentsVerifiedCount,
        pendingTechnicalHandovers,
        activeTechnicalProjects: activeProjects,
      },
      monthlyTrends,
      serviceRevenueShare,
      topPerformingBgas,
      conversionFunnel: {
        clients: totalClients,
        enquiries: totalEnquiries,
        quotations: totalQuotations,
        accepted: acceptedQuotations,
        workOrders: totalWorkOrders,
        completed: completedProjects,
      },
    };

    appCache.set('admin:dashboard-stats', result, 60);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to fetch admin stats' });
  }
});

// 2. BGA Management List (Cached for 30s)
router.get('/bgas', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { status, search } = req.query;
    const cacheKey = `admin:bgas:${status || 'ALL'}:${search || ''}`;
    const cached = appCache.get(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const where: any = { role: Role.BGA };

    if (status && status !== 'ALL') {
      where.status = status as BgaStatus;
    }

    if (search) {
      where.OR = [
        { name: { contains: String(search), mode: 'insensitive' } },
        { email: { contains: String(search), mode: 'insensitive' } },
        { mobile: { contains: String(search) } },
        { panNumber: { contains: String(search), mode: 'insensitive' } },
      ];
    }

    const bgas = await prisma.user.findMany({
      where,
      select: {
        id: true,
        name: true,
        email: true,
        mobile: true,
        status: true,
        dob: true,
        address: true,
        city: true,
        district: true,
        state: true,
        pinCode: true,
        panNumber: true,
        panVerified: true,
        panVerifiedAt: true,
        aadhaarNumber: true,
        aadhaarMasked: true,
        aadhaarVerified: true,
        aadhaarVerifiedAt: true,
        kycSubmittedAt: true,
        bankName: true,
        bankAccountHolder: true,
        bankAccountNumber: true,
        bankIfsc: true,
        bankVerified: true,
        bankVerifiedAt: true,
        profileImageUrl: true,
        panDocumentUrl: true,
        addressProofUrl: true,
        bankProofUrl: true,
        agreementAccepted: true,
        agreementAcceptedAt: true,
        agreementDocumentUrl: true,
        lastLoginAt: true,
        rejectionReason: true,
        statusNotes: true,
        approvedAt: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: {
            clients: true,
            enquiries: true,
            commissions: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const payload = { bgas };
    appCache.set(cacheKey, payload, 30);
    res.json(payload);
  } catch (error) {
    res.status(500).json({ error: 'Failed to load BGAs' });
  }
});

// 2b. Complete Associate Profile by ID
router.get('/bgas/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const bga = await prisma.user.findUnique({
      where: { id },
      include: {
        clients: {
          include: {
            enquiries: {
              select: {
                id: true,
                serviceCategory: true,
                expectedBudget: true,
                status: true,
                createdAt: true,
              },
            },
            quotations: {
              select: {
                id: true,
                quotationNumber: true,
                totalAmount: true,
                status: true,
              },
            },
            _count: {
              select: { workOrders: true },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        enquiries: {
          include: {
            client: { select: { id: true, clientName: true, businessName: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
        quotations: {
          include: {
            client: { select: { id: true, clientName: true, businessName: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
        workOrders: {
          include: {
            client: { select: { id: true, clientName: true, businessName: true } },
            project: {
              select: {
                id: true,
                projectNumber: true,
                status: true,
                progressPercentage: true,
              },
            },
            payments: {
              select: {
                id: true,
                amount: true,
                paymentType: true,
                status: true,
                transactionReference: true,
                paymentDate: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        commissions: {
          include: {
            client: { select: { id: true, clientName: true, businessName: true } },
            workOrder: { select: { id: true, workOrderNumber: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!bga || bga.role !== Role.BGA) {
      res.status(404).json({ error: 'Associate profile not found' });
      return;
    }

    // Comprehensive Audit Logs for this Associate (logins, registrations, status updates, actions on this BGA)
    const auditLogs = await prisma.auditLog.findMany({
      where: {
        OR: [
          { userId: id },
          { userEmail: bga.email },
          { entityId: id },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 60,
    });

    // Performance metrics calculated from real DB records
    const totalClients = bga.clients.length;
    const enquiriesApproved = bga.enquiries.filter((e) => e.status === EnquiryStatus.APPROVED).length;
    const enquiriesPending = bga.enquiries.filter(
      (e) => e.status === EnquiryStatus.SUBMITTED || e.status === EnquiryStatus.UNDER_REVIEW
    ).length;
    const enquiriesRejected = bga.enquiries.filter((e) => e.status === EnquiryStatus.REJECTED).length;
    const enquiriesChangesRequested = bga.enquiries.filter(
      (e) => e.status === EnquiryStatus.CHANGES_REQUESTED
    ).length;

    const activeProjects = bga.workOrders.filter(
      (w) => w.project && ['READY_TO_START', 'IN_PROGRESS', 'UNDER_REVIEW', 'CORRECTION_REQUIRED'].includes(w.project.status)
    ).length;
    const completedProjects = bga.workOrders.filter((w) => w.project && w.project.status === 'COMPLETED').length;

    const totalCommissionEarned = bga.commissions.reduce((acc, c) => acc + c.calculatedCommission, 0);
    const pendingCommission = bga.commissions
      .filter((c) => c.payoutStatus === CommissionPayout.UNPAID)
      .reduce((acc, c) => acc + c.calculatedCommission, 0);
    const paidCommission = bga.commissions
      .filter((c) => c.payoutStatus === CommissionPayout.PROCESSED)
      .reduce((acc, c) => acc + c.calculatedCommission, 0);

    // Strip sensitive password hash
    const { passwordHash, ...safeProfile } = bga;
    (safeProfile as any).auditLogs = auditLogs;

    res.json({
      associate: safeProfile,
      metrics: {
        totalClients,
        enquiries: {
          total: bga.enquiries.length,
          approved: enquiriesApproved,
          pending: enquiriesPending,
          rejected: enquiriesRejected,
          changesRequested: enquiriesChangesRequested,
        },
        projects: {
          total: bga.workOrders.filter((w) => w.project).length,
          active: activeProjects,
          completed: completedProjects,
        },
        commissions: {
          totalEarned: totalCommissionEarned,
          pending: pendingCommission,
          paid: paidCommission,
        },
      },
    });
  } catch (error: any) {
    console.error('Error loading associate profile:', error);
    res.status(500).json({ error: 'Failed to load associate profile' });
  }
});

// 2b-download. Download All Uploaded Documents for an Associate as a ZIP archive
router.get('/bgas/:id/documents/download-all', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const bga = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        role: true,
        panDocumentUrl: true,
        addressProofUrl: true,
        bankProofUrl: true,
        agreementDocumentUrl: true,
        profileImageUrl: true,
      },
    });

    if (!bga || bga.role !== Role.BGA) {
      res.status(404).json({ error: 'Associate not found' });
      return;
    }

    const uploadDir = path.resolve(__dirname, '../../uploads');
    const docSpecs: Array<{ label: string; url: string | null | undefined }> = [
      { label: 'PAN_Card', url: bga.panDocumentUrl },
      { label: 'Address_Proof', url: bga.addressProofUrl },
      { label: 'Bank_Proof', url: bga.bankProofUrl },
      { label: 'BGA_Agreement', url: bga.agreementDocumentUrl },
      { label: 'Profile_Photo', url: bga.profileImageUrl },
    ];

    const entries: Array<{ name: string; data: Buffer }> = [];
    for (const spec of docSpecs) {
      if (!spec.url) continue;
      const cleanRel = spec.url.split('?')[0].replace(/^\/+/, '');
      const relWithoutUploads = cleanRel.startsWith('uploads/') ? cleanRel.slice('uploads/'.length) : cleanRel;
      const resolvedPath = path.resolve(uploadDir, path.basename(relWithoutUploads));
      if (!resolvedPath.startsWith(uploadDir + path.sep) && resolvedPath !== uploadDir) continue;
      if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) continue;

      const ext = path.extname(resolvedPath) || '.bin';
      entries.push({
        name: `${spec.label}${ext}`,
        data: fs.readFileSync(resolvedPath),
      });
    }

    if (entries.length === 0) {
      res.status(404).json({ error: 'No uploaded documents found on server for this associate' });
      return;
    }

    const zipBuffer = createZipBuffer(entries);
    const safeName = (bga.name || 'Associate').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
    const zipFilename = `${bga.id}_${safeName}_Documents.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);
    res.setHeader('Content-Length', String(zipBuffer.length));
    res.send(zipBuffer);
  } catch (error: any) {
    console.error('Error bundling associate documents:', error);
    res.status(500).json({ error: 'Failed to bundle associate documents' });
  }
});

// 2c. Secure Associate Password Reset (Triggers secure reset email link; supports optional manual reset)
router.post('/bgas/:id/reset-password', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { newPassword, sendEmail: shouldSendEmail = true } = req.body;

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      res.status(404).json({ error: 'User account not found' });
      return;
    }

    // Default & Recommended: Generate secure token and send official password reset email
    if (shouldSendEmail && !newPassword) {
      await prisma.passwordResetToken.deleteMany({
        where: { userId: user.id },
      });

      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

      await prisma.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash,
          expiresAt,
        },
      });

      const rawOrigin = req.headers.origin || req.headers.referer || process.env.APP_URL || 'http://localhost:5173';
      let appBaseUrl = 'http://localhost:5173';
      try {
        const parsedUrl = new URL(typeof rawOrigin === 'string' ? rawOrigin : 'http://localhost:5173');
        appBaseUrl = `${parsedUrl.protocol}//${parsedUrl.host}`;
      } catch {
        appBaseUrl = process.env.APP_URL || 'http://localhost:5173';
      }

      const resetLink = `${appBaseUrl}/reset-password?token=${rawToken}`;

      await sendPasswordResetEmail({
        name: user.name,
        email: user.email,
        resetLink,
        ip: req.ip,
      });

      await logAudit(
        req.user!.id,
        req.user!.email,
        req.user!.role,
        'ADMIN_TRIGGERED_PASSWORD_RESET_EMAIL',
        'USER',
        id,
        { targetEmail: user.email },
        req.ip
      );

      res.json({
        success: true,
        message: `Password reset email dispatched to ${user.email}. The user will receive single-use reset instructions valid for 30 minutes.`,
      });
      return;
    }

    // Manual Admin override if an explicit new password was supplied
    const tempPassword = newPassword || `BGA@${Math.floor(100000 + Math.random() * 900000)}`;
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(tempPassword, salt);

    await prisma.user.update({
      where: { id },
      data: { passwordHash },
    });

    await logAudit(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      'ADMIN_RESET_BGA_PASSWORD',
      'USER',
      id,
      { targetEmail: user.email },
      req.ip
    );

    res.json({
      success: true,
      message: 'Password reset successfully',
      temporaryPassword: tempPassword,
    });
  } catch (error: any) {
    console.error('Admin password reset error:', error);
    res.status(500).json({ error: error?.message || 'Failed to reset password' });
  }
});

// 3. BGA Status Action (Approve, Reject, Activate, Suspend, Verify KYC/Bank)
router.post('/bgas/:id/status', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      action,
      status,
      reason,
      panVerified,
      aadhaarVerified,
      bankVerified,
      aadhaarNumber,
      panDocumentUrl,
      addressProofUrl,
      bankProofUrl,
      agreementDocumentUrl,
    } = req.body;

    const bga = await prisma.user.findUnique({ where: { id } });
    if (!bga || bga.role !== Role.BGA) {
      res.status(404).json({ error: 'BGA not found' });
      return;
    }

    const updateData: any = {};

    if (panDocumentUrl !== undefined) updateData.panDocumentUrl = panDocumentUrl ? String(panDocumentUrl).trim() : null;
    if (addressProofUrl !== undefined) updateData.addressProofUrl = addressProofUrl ? String(addressProofUrl).trim() : null;
    if (bankProofUrl !== undefined) updateData.bankProofUrl = bankProofUrl ? String(bankProofUrl).trim() : null;
    if (agreementDocumentUrl !== undefined) updateData.agreementDocumentUrl = agreementDocumentUrl ? String(agreementDocumentUrl).trim() : null;

    if (aadhaarNumber !== undefined) {
      const cleanAadhaar = String(aadhaarNumber).replace(/\D/g, '');
      if (cleanAadhaar.length === 12) {
        updateData.aadhaarNumber = cleanAadhaar;
        updateData.aadhaarMasked = `${cleanAadhaar.slice(0, 4)} ${cleanAadhaar.slice(4, 8)} ${cleanAadhaar.slice(8, 12)}`;
      } else if (cleanAadhaar.length === 0) {
        updateData.aadhaarNumber = null;
        updateData.aadhaarMasked = null;
      } else {
        updateData.aadhaarNumber = cleanAadhaar;
        updateData.aadhaarMasked = String(aadhaarNumber).trim();
      }
    }

    if (panVerified !== undefined) {
      updateData.panVerified = Boolean(panVerified);
      if (Boolean(panVerified)) updateData.panVerifiedAt = new Date();
    }
    if (aadhaarVerified !== undefined) {
      updateData.aadhaarVerified = Boolean(aadhaarVerified);
      if (Boolean(aadhaarVerified)) updateData.aadhaarVerifiedAt = new Date();
    }
    if (bankVerified !== undefined) {
      updateData.bankVerified = Boolean(bankVerified);
      updateData.bankVerifiedAt = Boolean(bankVerified) ? new Date() : null;
    }

    const effectivePan = panVerified !== undefined ? Boolean(panVerified) : bga.panVerified;
    const effectiveAadhaar = aadhaarVerified !== undefined ? Boolean(aadhaarVerified) : bga.aadhaarVerified;
    const effectiveBank = bankVerified !== undefined ? Boolean(bankVerified) : bga.bankVerified;

    // AUTO-DEMOTE SAFETY: If any KYC document is revoked for an ACTIVE associate,
    // automatically downgrade account to VERIFICATION_PENDING so portal access is suspended.
    if (
      bga.status === BgaStatus.ACTIVE &&
      !action &&
      (!effectivePan || !effectiveAadhaar || !effectiveBank)
    ) {
      updateData.status = BgaStatus.VERIFICATION_PENDING;
      updateData.statusNotes = 'Demoted from ACTIVE: One or more KYC compliance verifications (PAN, Aadhaar, or Bank) were revoked or marked unverified.';
      await createNotification(
        bga.id,
        'KYC Compliance Verification Pending',
        'Your active portal status is temporarily paused because one or more KYC verification records were revoked for administrative review.',
        'WARNING'
      );
    }

    if (action === 'APPROVE_AND_ACTIVATE') {
      // STRICT KYC ENFORCEMENT: All 3 documents (PAN, Aadhaar, Bank) must be verified before activating
      if (!effectivePan || !effectiveAadhaar || !effectiveBank) {
        res.status(400).json({
          error: 'Cannot approve and activate associate. All three compliance items (PAN Card, Aadhaar, and Bank Account) must be verified first.',
          missingVerifications: {
            pan: !effectivePan,
            aadhaar: !effectiveAadhaar,
            bank: !effectiveBank,
          },
        });
        return;
      }

      updateData.status = BgaStatus.ACTIVE;
      updateData.approvedAt = new Date();
      updateData.approvedById = req.user!.id;
      updateData.panVerified = true;
      if (!bga.panVerifiedAt) updateData.panVerifiedAt = new Date();
      updateData.aadhaarVerified = true;
      if (!bga.aadhaarVerifiedAt) updateData.aadhaarVerifiedAt = new Date();
      updateData.bankVerified = true;
      if (!bga.bankVerifiedAt) updateData.bankVerifiedAt = new Date();

      await createNotification(
        bga.id,
        'Congratulations! Your BGA Account is Approved & Active',
        'Your profile, KYC, and banking documents have been verified and approved. You now have full access to register clients and earn commissions.',
        'SUCCESS',
        '/bga/dashboard'
      );

      // Send email notification to associate
      sendKycStatusEmail({
        name: bga.name,
        email: bga.email,
        status: 'APPROVED',
        remarks: reason || 'Your KYC, identity, and profile documents have been officially approved.',
      }).catch((err) => console.error('Failed to send KYC approval email:', err));
    } else if (action === 'REJECT') {
      updateData.status = BgaStatus.REJECTED;
      updateData.rejectionReason = reason || 'Documentation failed verification criteria.';

      await createNotification(
        bga.id,
        'BGA Registration Not Approved',
        `Your application was rejected. Reason: ${updateData.rejectionReason}`,
        'WARNING'
      );

      // Send email notification to associate
      sendKycStatusEmail({
        name: bga.name,
        email: bga.email,
        status: 'REJECTED',
        remarks: updateData.rejectionReason,
      }).catch((err) => console.error('Failed to send KYC rejection email:', err));
    } else if (action === 'SUSPEND') {
      updateData.status = BgaStatus.SUSPENDED;
      updateData.statusNotes = reason || 'Suspended by admin.';

      await createNotification(
        bga.id,
        'Account Suspended',
        'Your BGA portal account has been temporarily suspended by management.',
        'WARNING'
      );
    } else if (action === 'ACTIVATE') {
      updateData.status = BgaStatus.ACTIVE;
      await createNotification(bga.id, 'Account Activated', 'Your account has been reactivated.', 'SUCCESS');
    } else if (status) {
      updateData.status = status;
    }

    const updated = await prisma.user.update({
      where: { id },
      data: updateData,
    });

    invalidateUserCache(id);
    appCache.invalidatePrefix('admin:');
    appCache.invalidatePrefix('bga:');

    await logAudit(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      `BGA_STATUS_UPDATED_${action || 'UPDATE'}`,
      'USER',
      id,
      { previousStatus: bga.status, newStatus: updated.status, updateData },
      req.ip
    );

    res.json({ message: 'BGA status updated successfully', bga: updated });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update BGA status' });
  }
});

// 4. Service Categories Management
router.get('/services', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const services = await prisma.serviceItem.findMany({
      orderBy: [{ category: 'asc' }, { name: 'asc' }],
    });
    res.json({ services });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch services' });
  }
});

router.post('/services', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { category, name, code, description, basePrice, defaultCommissionRate, isMonthly } = req.body;

    const service = await prisma.serviceItem.create({
      data: {
        category,
        name,
        code: code.trim().toUpperCase(),
        description,
        basePrice: parseFloat(basePrice) || 0,
        defaultCommissionRate: parseFloat(defaultCommissionRate) || 10,
        isMonthly: Boolean(isMonthly),
      },
    });

    await logAudit(req.user!.id, req.user!.email, req.user!.role, 'CREATE_SERVICE', 'SERVICE', service.id, { service });
    res.status(201).json({ service });
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Failed to create service' });
  }
});

router.put('/services/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, description, basePrice, defaultCommissionRate, isActive, isMonthly } = req.body;

    const service = await prisma.serviceItem.update({
      where: { id },
      data: {
        name,
        description,
        basePrice: parseFloat(basePrice),
        defaultCommissionRate: parseFloat(defaultCommissionRate),
        isActive,
        isMonthly,
      },
    });

    await logAudit(req.user!.id, req.user!.email, req.user!.role, 'UPDATE_SERVICE', 'SERVICE', id, { service });
    res.json({ service });
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Failed to update service' });
  }
});

// 5. Company Resources Management
router.get('/resources', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const resources = await prisma.companyResource.findMany({
      orderBy: { createdAt: 'desc' },
    });
    res.json({ resources });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch resources' });
  }
});

router.post('/resources', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { title, description, category, serviceCategory, fileUrl, fileType, isPublished } = req.body;

    const resource = await prisma.companyResource.create({
      data: {
        title,
        description,
        category,
        serviceCategory: serviceCategory || null,
        fileUrl: fileUrl || '/sample-resource.pdf',
        fileType: fileType || 'PDF',
        isPublished: isPublished !== undefined ? Boolean(isPublished) : true,
        isConfidential: false,
        uploadedById: req.user!.id,
      },
    });

    await logAudit(req.user!.id, req.user!.email, req.user!.role, 'CREATE_RESOURCE', 'RESOURCE', resource.id, { title });
    res.status(201).json({ resource });
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Failed to create resource' });
  }
});

router.put('/resources/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { title, description, category, serviceCategory, isPublished } = req.body;

    const resource = await prisma.companyResource.update({
      where: { id },
      data: {
        ...(title !== undefined && { title }),
        ...(description !== undefined && { description }),
        ...(category !== undefined && { category }),
        ...(serviceCategory !== undefined && { serviceCategory: serviceCategory || null }),
        ...(isPublished !== undefined && { isPublished: Boolean(isPublished) }),
        isConfidential: false,
      },
    });

    await logAudit(req.user!.id, req.user!.email, req.user!.role, 'UPDATE_RESOURCE', 'RESOURCE', id, { title: resource.title });
    res.json({ resource });
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Failed to update resource' });
  }
});

router.delete('/resources/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    await prisma.companyResource.delete({ where: { id } });
    await logAudit(req.user!.id, req.user!.email, req.user!.role, 'DELETE_RESOURCE', 'RESOURCE', id);
    res.json({ message: 'Resource deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete resource' });
  }
});

// 6. Client Management & Ownership Transfer (Cached for 30s)
router.get('/clients', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cached = appCache.get('admin:clients');
    if (cached) {
      res.json(cached);
      return;
    }

    const clients = await prisma.client.findMany({
      include: {
        bga: { select: { id: true, name: true, email: true, mobile: true } },
        _count: { select: { enquiries: true, quotations: true, workOrders: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const enrichedClients = clients.map((c) => {
      let displayLocation = c.location;
      let addressDetails: any = null;
      try {
        if (c.location && c.location.startsWith('{')) {
          const parsed = JSON.parse(c.location);
          addressDetails = parsed;
          displayLocation = parsed.city ? `${parsed.city}${parsed.state ? ', ' + parsed.state : ''}` : (parsed.fullAddress || c.location);
        }
      } catch {}
      return {
        ...c,
        location: displayLocation,
        displayLocation,
        addressDetails,
      };
    });

    const payload = { clients: enrichedClients };
    appCache.set('admin:clients', payload, 30);
    res.json(payload);
  } catch (error) {
    res.status(500).json({ error: 'Failed to load clients' });
  }
});

// Comprehensive Unified Client Activity Timeline (Admin view)
router.get('/clients/:id/activity-timeline', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const timeline = await getClientActivityTimeline(id, {
      id: req.user!.id,
      role: req.user!.role as Role,
      name: req.user!.name,
    });

    if (!timeline) {
      res.status(404).json({ error: 'Client not found' });
      return;
    }

    res.json(timeline);
  } catch (error: any) {
    console.error('Admin activity timeline error:', error);
    res.status(500).json({ error: 'Failed to fetch client activity timeline' });
  }
});

// Transfer Client Ownership (Strictly Admin only, fully audited)
router.post('/clients/:id/transfer-ownership', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { newBgaId, reason } = req.body;

    if (!newBgaId) {
      res.status(400).json({ error: 'Target BGA ID is required for transfer' });
      return;
    }

    const client = await prisma.client.findUnique({
      where: { id },
      include: { bga: true },
    });

    if (!client) {
      res.status(404).json({ error: 'Client not found' });
      return;
    }

    const targetBga = await prisma.user.findUnique({
      where: { id: newBgaId },
    });

    if (!targetBga || targetBga.role !== Role.BGA || targetBga.status !== BgaStatus.ACTIVE) {
      res.status(400).json({ error: 'Target user is not an active BGA' });
      return;
    }

    const previousBga = client.bga;

    // Update Client Owner
    const updatedClient = await prisma.client.update({
      where: { id },
      data: { bgaId: targetBga.id },
    });

    // Notify both BGAs
    await createNotification(
      targetBga.id,
      'Client Transferred to Your Account',
      `Client '${client.clientName}' (${client.businessName}) has been reassigned to you by Company Administration.`,
      'INFO',
      '/bga/clients'
    );

    await createNotification(
      previousBga.id,
      'Client Ownership Reassigned',
      `Client '${client.clientName}' has been reassigned to another associate by Administration. Reason: ${reason || 'Administrative re-allocation'}`,
      'WARNING'
    );

    // Audit Log Transfer
    await logAudit(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      'CLIENT_OWNERSHIP_TRANSFER',
      'CLIENT',
      client.id,
      {
        clientName: client.clientName,
        fromBga: { id: previousBga.id, name: previousBga.name, email: previousBga.email },
        toBga: { id: targetBga.id, name: targetBga.name, email: targetBga.email },
        reason: reason || 'Admin re-assignment',
      },
      req.ip
    );

    res.json({ message: 'Client ownership successfully transferred', client: updatedClient });
  } catch (error) {
    res.status(500).json({ error: 'Failed to transfer client ownership' });
  }
});

// 7. Enquiry Management & Approvals (Cached for 30s)
router.get('/enquiries', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { status } = req.query;
    const cacheKey = `admin:enquiries:${status || 'ALL'}`;
    const cached = appCache.get(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const where: any = {};
    if (status && status !== 'ALL') {
      where.status = status as EnquiryStatus;
    }

    const enquiries = await prisma.enquiry.findMany({
      where,
      include: {
        client: true,
        bga: { select: { id: true, name: true, email: true, mobile: true } },
        quotations: { select: { id: true, quotationNumber: true, version: true, status: true, totalAmount: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const payload = { enquiries };
    appCache.set(cacheKey, payload, 30);
    res.json(payload);
  } catch (error) {
    res.status(500).json({ error: 'Failed to load enquiries' });
  }
});

router.post('/enquiries/:id/review', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { action, notes } = req.body; // APPROVE, REJECT, REQUEST_CHANGES

    const enquiry = await prisma.enquiry.findUnique({
      where: { id },
      include: { bga: true, client: true },
    });

    if (!enquiry) {
      res.status(404).json({ error: 'Enquiry not found' });
      return;
    }

    let newStatus: EnquiryStatus = EnquiryStatus.APPROVED;
    let notifTitle = 'Enquiry Approved by Management';
    let notifMsg = `Your enquiry for ${enquiry.client.clientName} (${enquiry.serviceCategory}) has been approved. Accounts has been assigned to prepare the official quotation.`;
    let notifType: 'SUCCESS' | 'WARNING' | 'ACTION_REQUIRED' = 'SUCCESS';

    if (action === 'REJECT') {
      newStatus = EnquiryStatus.REJECTED;
      notifTitle = '⚠️ Action Required: Enquiry Rejected by Management';
      notifMsg = `Management rejected enquiry ${enquiry.id} for client ${enquiry.client.clientName}. Reason: "${notes || 'Scope or feasibility constraints.'}". Please inform the client and record their response.`;
      notifType = 'ACTION_REQUIRED';
    } else if (action === 'REQUEST_CHANGES') {
      newStatus = EnquiryStatus.CHANGES_REQUESTED;
      notifTitle = 'Enquiry Scope Changes Requested';
      notifMsg = `Management requested changes for ${enquiry.client.clientName}. Details: ${notes}`;
      notifType = 'ACTION_REQUIRED';
    }

    const updated = await prisma.enquiry.update({
      where: { id },
      data: {
        status: newStatus,
        adminNotes: notes || null,
        reviewedById: req.user!.id,
        reviewedAt: new Date(),
      },
    });

    // If approved, automatically create a Quotation task for Accounts & notify Accounts
    if (action === 'APPROVE') {
      const existingQuotation = await prisma.quotation.findFirst({
        where: { enquiryId: enquiry.id },
      });

      if (!existingQuotation) {
        const quotationNumber = `QT-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
        await prisma.quotation.create({
          data: {
            quotationNumber,
            version: 1,
            enquiryId: enquiry.id,
            clientId: enquiry.clientId,
            bgaId: enquiry.bgaId,
            serviceCategory: enquiry.serviceCategory,
            serviceScope: enquiry.requirements,
            serviceFee: enquiry.expectedBudget || 0,
            totalAmount: enquiry.expectedBudget || 0,
            advanceRequiredPercent: enquiry.serviceCategory === ServiceCategoryType.DIGITAL_MARKETING ? 100 : 50,
            advanceRequiredAmount:
              enquiry.serviceCategory === ServiceCategoryType.DIGITAL_MARKETING
                ? enquiry.expectedBudget || 0
                : (enquiry.expectedBudget || 0) * 0.5,
            paymentTerms:
              enquiry.serviceCategory === ServiceCategoryType.DIGITAL_MARKETING
                ? '100% advance full payment required prior to campaign strategy, setup, and execution.'
                : '50% Advance on Kick-off, 50% on Delivery Completion',
            validityDate: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000),
            status: QuotationStatus.REQUESTED,
            adminApprovalStatus: 'PENDING',
          },
        });
      } else {
        const isDm = enquiry.serviceCategory === ServiceCategoryType.DIGITAL_MARKETING;
        const total = enquiry.expectedBudget || existingQuotation.totalAmount;
        await prisma.quotation.update({
          where: { id: existingQuotation.id },
          data: {
            serviceFee: enquiry.expectedBudget || existingQuotation.serviceFee,
            serviceScope: enquiry.requirements || existingQuotation.serviceScope,
            totalAmount: total,
            advanceRequiredPercent: isDm ? 100 : (existingQuotation.advanceRequiredPercent || 50),
            advanceRequiredAmount: isDm ? total : total * 0.5,
            paymentTerms: isDm
              ? '100% advance full payment required prior to campaign strategy, setup, and execution.'
              : existingQuotation.paymentTerms,
          },
        });
      }

      // Notify Accounts users
      const accountsUsers = await prisma.user.findMany({ where: { role: Role.ACCOUNTS } });
      for (const acc of accountsUsers) {
        await createNotification(
          acc.id,
          'New Approved Enquiry - Quotation Task Assigned',
          `Admin approved enquiry for ${enquiry.client.clientName} (${enquiry.serviceCategory}). Please prepare official quotation.`,
          'ACTION_REQUIRED',
          '/accounts/quotation-requests'
        );
      }
    }

    // Notify BGA
    const bgaNotifLink = action === 'APPROVE' ? '/bga/quotations' : `/bga?tab=enquiries&enquiryId=${enquiry.id}`;
    await createNotification(enquiry.bgaId, notifTitle, notifMsg, notifType, bgaNotifLink);

    // Invalidate caches
    appCache.invalidatePrefix('admin:');
    appCache.invalidatePrefix('accounts:');
    appCache.invalidatePrefix('bga:');

    // Audit Log
    await logAudit(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      `ENQUIRY_REVIEW_${action}`,
      'ENQUIRY',
      enquiry.id,
      { previousStatus: enquiry.status, newStatus, notes },
      req.ip
    );

    res.json({ message: `Enquiry status updated to ${newStatus}`, enquiry: updated });
  } catch (error) {
    res.status(500).json({ error: 'Failed to review enquiry' });
  }
});

// Quotations List & Admin Quotation Approvals
router.get('/quotations', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { status } = req.query;
    const where: any = {};
    if (status && status !== 'ALL') {
      where.status = status as QuotationStatus;
    }

    const rawQuotations = await prisma.quotation.findMany({
      where,
      include: {
        client: true,
        bga: { select: { id: true, name: true, email: true, mobile: true } },
        enquiry: true,
        reminders: { orderBy: { createdAt: 'desc' } },
        workOrder: {
          include: {
            payments: { orderBy: { createdAt: 'asc' } },
            project: {
              include: {
                deliverables: true,
                finalPaymentFollowUps: {
                  include: { bga: { select: { id: true, name: true } } },
                  orderBy: { createdAt: 'desc' },
                },
              },
            },
            commissions: { orderBy: { createdAt: 'desc' } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const quotations = await hydrateQuotationVersions(rawQuotations);
    res.json({ quotations });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load quotations' });
  }
});

router.get('/quotations/pending-approval', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawPending = await prisma.quotation.findMany({
      where: {
        OR: [
          { status: QuotationStatus.PENDING_ADMIN_APPROVAL },
          { adminApprovalStatus: 'PENDING', preparedById: { not: null } },
        ],
      },
      include: {
        client: true,
        bga: { select: { id: true, name: true, email: true, mobile: true } },
        enquiry: true,
        reminders: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const pendingQuotations = await hydrateQuotationVersions(rawPending);
    res.json({ quotations: pendingQuotations });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load pending quotation approvals' });
  }
});

router.post('/quotations/:id/review', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { action, notes } = req.body; // APPROVE, REQUEST_REVISION, REJECT

    const quotation = await prisma.quotation.findUnique({
      where: { id },
      include: { client: true, bga: true },
    });

    if (!quotation) {
      res.status(404).json({ error: 'Quotation not found' });
      return;
    }

    let newStatus: QuotationStatus = QuotationStatus.ADMIN_APPROVED;
    let adminApprovalStatus = 'APPROVED';

    if (action === 'APPROVE') {
      newStatus = QuotationStatus.ADMIN_APPROVED;
      adminApprovalStatus = 'APPROVED';

      // Notify Accounts
      const accountsUsers = await prisma.user.findMany({ where: { role: Role.ACCOUNTS } });
      for (const acc of accountsUsers) {
        await createNotification(
          acc.id,
          'Quotation Approved by Admin',
          `Official quotation ${quotation.quotationNumber} for ${quotation.client.clientName} approved by Admin and released to BGA.`,
          'SUCCESS',
          '/accounts/quotation-requests'
        );
      }

      // Notify BGA - Release to BGA
      await createNotification(
        quotation.bgaId,
        'Official Quotation Approved & Ready for Client',
        `Admin has approved official quotation ${quotation.quotationNumber} for ${quotation.client.clientName} (Total: Rs. ${quotation.totalAmount.toLocaleString('en-IN')}). You can now download the PDF and present it to the client.`,
        'SUCCESS',
        '/bga/quotations'
      );
    } else if (action === 'REQUEST_REVISION') {
      newStatus = QuotationStatus.REVISION_REQUESTED;
      adminApprovalStatus = 'REVISION_REQUESTED';

      // Notify Accounts with revision reason
      const accountsUsers = await prisma.user.findMany({ where: { role: Role.ACCOUNTS } });
      for (const acc of accountsUsers) {
        await createNotification(
          acc.id,
          'Quotation Revision Requested by Admin',
          `Admin requested changes on quotation ${quotation.quotationNumber} for ${quotation.client.clientName}. Note: ${notes || 'Revision required.'}`,
          'ACTION_REQUIRED',
          '/accounts/quotation-requests'
        );
      }
    } else if (action === 'REJECT') {
      newStatus = QuotationStatus.REJECTED;
      adminApprovalStatus = 'REJECTED';

      // Notify Accounts to make needed corrections and resubmit
      const accountsUsers = await prisma.user.findMany({ where: { role: Role.ACCOUNTS } });
      for (const acc of accountsUsers) {
        await createNotification(
          acc.id,
          'Quotation Rejected by Admin - Correction Required',
          `Quotation ${quotation.quotationNumber} for ${quotation.client.clientName} was rejected by Admin. Please make the needed corrections and resubmit for approval. Note: ${notes || 'Rejected - corrections needed.'}`,
          'WARNING',
          '/accounts/quotation-requests'
        );
      }
      await createNotification(
        quotation.bgaId,
        'Quotation Returned to Accounts for Corrections',
        `Admin has requested corrections on official quotation draft ${quotation.quotationNumber} for ${quotation.client.clientName}. Accounts Department is making the required adjustments.`,
        'INFO',
        '/bga/quotations'
      );
    }

    const updated = await prisma.quotation.update({
      where: { id },
      data: {
        status: newStatus,
        adminApprovalStatus,
        adminNotes: notes || null,
        adminReviewedAt: new Date(),
        adminReviewedById: req.user!.id,
        commissionApprovalStatus: action === 'APPROVE' ? 'APPROVED' : action === 'REQUEST_REVISION' ? 'REVISION_REQUESTED' : 'REJECTED',
        approvedCommissionRate: action === 'APPROVE' ? quotation.proposedCommissionRate : null,
      },
    });

    appCache.invalidatePrefix('admin:');
    appCache.invalidatePrefix('accounts:');
    appCache.invalidatePrefix('bga:');

    await logAudit(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      `QUOTATION_ADMIN_REVIEW_${action}`,
      'QUOTATION',
      quotation.id,
      { previousStatus: quotation.status, newStatus, adminApprovalStatus, notes },
      req.ip
    );

    res.json({ message: `Quotation updated to ${newStatus}`, quotation: updated });
  } catch (error) {
    res.status(500).json({ error: 'Failed to review quotation' });
  }
});

// Work Orders & Payment Verification / Technical Handover
router.get('/work-orders', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const workOrders = await prisma.workOrder.findMany({
      include: {
        client: true,
        bga: { select: { id: true, name: true, email: true, mobile: true } },
        quotation: true,
        payments: { orderBy: { createdAt: 'desc' } },
        project: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ workOrders });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load work orders' });
  }
});

router.get('/handovers/pending', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const pendingHandovers = await prisma.workOrder.findMany({
      where: {
        advanceVerified: true,
        handoverApproved: false,
      },
      include: {
        client: true,
        bga: { select: { id: true, name: true, email: true, mobile: true } },
        quotation: true,
        payments: { where: { status: PaymentStatus.VERIFIED }, orderBy: { createdAt: 'desc' } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ handovers: pendingHandovers });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load pending handovers' });
  }
});

router.post('/handovers/:id/review', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { action, notes } = req.body; // APPROVE, HOLD, REQUEST_CLARIFICATION

    const workOrder = await prisma.workOrder.findUnique({
      where: { id },
      include: {
        client: true,
        bga: true,
        quotation: true,
        project: true,
      },
    });

    if (!workOrder) {
      res.status(404).json({ error: 'Work order not found' });
      return;
    }

    if (!workOrder.advanceVerified) {
      res.status(400).json({ error: 'Cannot authorize technical handover before advance payment has been verified by Accounts' });
      return;
    }

    if (action === 'APPROVE') {
      const updatedWorkOrder = await prisma.workOrder.update({
        where: { id },
        data: {
          handoverApproved: true,
          handoverStatus: 'APPROVED',
          handoverApprovedAt: new Date(),
          handoverApprovedById: req.user!.id,
          handoverNotes: notes || null,
          status: WorkOrderStatus.IN_PRODUCTION,
        },
      });

      // Activate or create Technical Project
      let project = workOrder.project;
      if (!project) {
        const projectNumber = `PRJ-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
        project = await prisma.technicalProject.create({
          data: {
            projectNumber,
            workOrderId: workOrder.id,
            clientId: workOrder.clientId,
            serviceCategory: workOrder.serviceCategory,
            approvedScope: workOrder.agreedScope,
            status: ProjectStatus.READY_TO_START,
            progressPercentage: 0,
            startDate: new Date(),
          },
        });
      }

      // Notify Technical users
      const techUsers = await prisma.user.findMany({ where: { role: Role.TECHNICAL } });
      for (const t of techUsers) {
        await createNotification(
          t.id,
          'New Project Handed Over - Ready to Start',
          `Admin authorized technical handover for ${workOrder.client.clientName} (${workOrder.serviceCategory}). Work Order: ${workOrder.workOrderNumber}.`,
          'ACTION_REQUIRED',
          '/technical/projects'
        );
      }

      // Notify BGA
      await createNotification(
        workOrder.bgaId,
        'Technical Handover Approved',
        `Admin has approved technical handover for ${workOrder.client.clientName}. Project has been dispatched to the Technical team!`,
        'SUCCESS',
        '/bga/projects'
      );

      appCache.invalidatePrefix('admin:');
      appCache.invalidatePrefix('accounts:');
      appCache.invalidatePrefix('technical:');
      appCache.invalidatePrefix('bga:');

      await logAudit(
        req.user!.id,
        req.user!.email,
        req.user!.role,
        'TECHNICAL_HANDOVER_APPROVED',
        'WORK_ORDER',
        workOrder.id,
        { workOrderNumber: workOrder.workOrderNumber, notes },
        req.ip
      );

      res.json({ message: 'Technical handover authorized. Project is now active in Technical Department.', workOrder: updatedWorkOrder, project });
      return;
    } else if (action === 'HOLD') {
      const updatedWorkOrder = await prisma.workOrder.update({
        where: { id },
        data: {
          handoverStatus: 'ON_HOLD',
          handoverNotes: notes || 'Project placed on hold by Admin',
        },
      });

      // Notify Accounts and BGA
      await createNotification(
        workOrder.bgaId,
        'Project Placed on Hold by Admin',
        `Technical handover for ${workOrder.client.clientName} placed on hold. Reason: ${notes || 'Pending administrative review.'}`,
        'WARNING',
        '/bga/projects'
      );

      res.json({ message: 'Handover held successfully', workOrder: updatedWorkOrder });
      return;
    } else if (action === 'REQUEST_CLARIFICATION') {
      const updatedWorkOrder = await prisma.workOrder.update({
        where: { id },
        data: {
          handoverStatus: 'CLARIFICATION_REQUESTED',
          handoverNotes: notes || 'Clarification requested by Admin',
        },
      });

      // Notify Accounts
      const accountsUsers = await prisma.user.findMany({ where: { role: Role.ACCOUNTS } });
      for (const acc of accountsUsers) {
        await createNotification(
          acc.id,
          'Handover Clarification Requested by Admin',
          `Admin requested payment/scope clarification on work order ${workOrder.workOrderNumber} (${workOrder.client.clientName}). Note: ${notes}`,
          'ACTION_REQUIRED',
          '/accounts/work-orders'
        );
      }

      res.json({ message: 'Clarification requested', workOrder: updatedWorkOrder });
      return;
    } else {
      res.status(400).json({ error: 'Invalid handover review action' });
      return;
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to review technical handover' });
  }
});

// 8. Commission Approvals & Payout Management
router.get('/commissions', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const commissions = await prisma.commission.findMany({
      include: {
        bga: {
          select: {
            id: true,
            name: true,
            email: true,
            mobile: true,
            bankAccountHolder: true,
            bankAccountNumber: true,
            bankIfsc: true,
            bankVerified: true,
          },
        },
        client: { select: { id: true, clientName: true, businessName: true } },
        workOrder: { select: { id: true, workOrderNumber: true, totalValue: true } },
        payment: { select: { id: true, amount: true, transactionReference: true, paymentDate: true } },
        project: { select: { id: true, projectNumber: true, status: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ commissions });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load commissions' });
  }
});

router.post('/commissions/:id/approve', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { action, notes } = req.body; // APPROVE or REJECT

    const comm = await prisma.commission.findUnique({
      where: { id },
      include: { bga: true, client: true, workOrder: true },
    });

    if (!comm) {
      res.status(404).json({ error: 'Commission record not found' });
      return;
    }

    // Payout Security Check: Bank account MUST be verified before funds disbursement
    if (!comm.bga.bankVerified && action === 'APPROVE') {
      res.status(400).json({
        error: 'Cannot process approval: Associate bank account is pending verification by Admin. Please review and verify bank details in BGA Management before approving payout.'
      });
      return;
    }

    const isApprove = action === 'APPROVE';
    if (!isApprove && (!notes || !notes.trim())) {
      res.status(400).json({ error: 'A mandatory reason is required when rejecting a commission request.' });
      return;
    }

    const updated = await prisma.commission.update({
      where: { id },
      data: {
        approvalStatus: isApprove ? CommissionApproval.APPROVED : CommissionApproval.REJECTED,
        approvedById: req.user!.id,
        approvedAt: new Date(),
        rejectionReason: !isApprove ? notes.trim() : null,
        notes: notes ? `${comm.notes || ''} | ${action}: ${notes.trim()}` : comm.notes,
      },
    });

    if (isApprove) {
      // 1. Notify BGA
      await createNotification(
        comm.bgaId,
        'Commission Payout Approved',
        `Your commission of ₹${comm.calculatedCommission.toLocaleString('en-IN')} (${comm.commissionRate}%) for ${comm.client.clientName} has been approved by Admin and queued for bank disbursement.`,
        'SUCCESS',
        '/bga?tab=earnings'
      );

      // 2. Notify Accounts (Stage 4)
      const accountsUsers = await prisma.user.findMany({ where: { role: Role.ACCOUNTS } });
      for (const acc of accountsUsers) {
        await createNotification(
          acc.id,
          'BGA Commission Approved – Payment Required',
          `Admin approved commission of ₹${comm.calculatedCommission.toLocaleString('en-IN')} (${comm.commissionRate}%) for BGA ${comm.bga.name} (Client: ${comm.client.clientName}). Payout disbursement required.`,
          'ACTION_REQUIRED',
          '/accounts?tab=commission-payouts'
        );
      }
    } else {
      // Notify BGA and Accounts of Rejection
      await createNotification(
        comm.bgaId,
        'Commission Approval Rejected',
        `Your commission request for ${comm.client.clientName} was rejected by Admin. Reason: "${notes.trim()}".`,
        'WARNING',
        '/bga?tab=earnings'
      );

      const accountsUsers = await prisma.user.findMany({ where: { role: Role.ACCOUNTS } });
      for (const acc of accountsUsers) {
        await createNotification(
          acc.id,
          'Commission Approval Rejected by Admin',
          `Commission for BGA ${comm.bga.name} (${comm.client.clientName}) was rejected by Admin. Reason: "${notes.trim()}".`,
          'INFO',
          '/accounts?tab=work-orders'
        );
      }
    }

    await logAudit(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      `COMMISSION_${action}`,
      'COMMISSION',
      id,
      { amount: comm.calculatedCommission, notes },
      req.ip
    );

    appCache.invalidatePrefix('accounts:');
    appCache.invalidatePrefix('bga:');
    appCache.invalidatePrefix('admin:');

    res.json({ message: `Commission ${action} successful`, commission: updated });
  } catch (error) {
    res.status(500).json({ error: 'Failed to process commission approval' });
  }
});

// Mark Commission as Paid (Disbursed)
router.post('/commissions/:id/payout', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { payoutReference, notes } = req.body;

    const utrValidation = validateBankUtr(payoutReference, 'BANK_TRANSFER');
    if (!utrValidation.isValid) {
      res.status(400).json({ error: utrValidation.error, hint: utrValidation.hint });
      return;
    }

    const comm = await prisma.commission.findUnique({
      where: { id },
      include: { bga: true },
    });

    if (!comm) {
      res.status(404).json({ error: 'Commission record not found' });
      return;
    }

    // Payout Security Check: Bank account MUST be verified before funds disbursement
    if (!comm.bga.bankVerified) {
      res.status(400).json({
        error: 'Cannot process payout: Associate bank account is pending verification by Admin. Please review and verify bank details in BGA Management before disbursing funds.'
      });
      return;
    }

    const updated = await prisma.commission.update({
      where: { id },
      data: {
        payoutStatus: CommissionPayout.PROCESSED,
        payoutReference,
        payoutDate: new Date(),
        notes: notes ? `${comm.notes || ''} | Payout: ${notes}` : comm.notes,
      },
    });

    await createNotification(
      comm.bgaId,
      'Commission Disbursed to Bank Account',
      `Rs. ${comm.calculatedCommission.toLocaleString()} disbursed via Ref #${payoutReference} to your verified bank account.`,
      'SUCCESS',
      '/bga/earnings'
    );

    await logAudit(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      'COMMISSION_PAYOUT_DISBURSED',
      'COMMISSION',
      id,
      { amount: comm.calculatedCommission, payoutReference },
      req.ip
    );

    res.json({ message: 'Commission payout recorded', commission: updated });
  } catch (error) {
    res.status(500).json({ error: 'Failed to record payout' });
  }
});

// 9. System Settings & Workflow Toggles
router.get('/settings', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const settings = await prisma.systemSetting.findMany();
    res.json({ settings });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch system settings' });
  }
});

router.post('/settings', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { settings } = req.body; // array of { key, value }

    if (!Array.isArray(settings)) {
      res.status(400).json({ error: 'Expected an array of settings' });
      return;
    }

    for (const item of settings) {
      await prisma.systemSetting.upsert({
        where: { key: item.key },
        update: { value: String(item.value) },
        create: { key: item.key, value: String(item.value) },
      });
    }

    await logAudit(req.user!.id, req.user!.email, req.user!.role, 'UPDATE_SYSTEM_SETTINGS', 'SYSTEM', undefined, settings);
    res.json({ message: 'Settings saved successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to save settings' });
  }
});

// 10. Audit Logs
router.get('/audit-logs', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const logs = await prisma.auditLog.findMany({
      take: 100,
      orderBy: { createdAt: 'desc' },
    });
    res.json({ logs });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load audit logs' });
  }
});

// 11. Identity Correction Review (Approve or Reject formal change requests)
router.post('/identity-corrections/:corrId/review', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { corrId } = req.params;
    const { bgaId, action, remarks } = req.body;

    if (!bgaId || !action || !['APPROVE', 'REJECT'].includes(action)) {
      res.status(400).json({ error: 'bgaId and valid action (APPROVE or REJECT) are required' });
      return;
    }

    const bga = await prisma.user.findUnique({ where: { id: bgaId } });
    if (!bga) {
      res.status(404).json({ error: 'Associate not found' });
      return;
    }

    const log = await prisma.auditLog.findFirst({
      where: {
        userId: bgaId,
        entityId: corrId,
        action: 'IDENTITY_CORRECTION_REQUEST',
      },
    });

    let requestDetails: any = {};
    if (log?.details) {
      try {
        requestDetails = JSON.parse(log.details);
      } catch {
        requestDetails = { raw: log.details };
      }
    }

    const isApprove = action === 'APPROVE';
    const updateData: any = {};

    if (isApprove && requestDetails.correctionType) {
      if (requestDetails.correctionType === 'PAN') {
        updateData.panNumber = requestDetails.proposedValue;
        updateData.panVerified = true;
        updateData.panVerifiedAt = new Date();
      } else if (requestDetails.correctionType === 'AADHAAR') {
        const cleanAadhaar = requestDetails.proposedValue.replace(/\D/g, '');
        const formatted = cleanAadhaar.length === 12
          ? `${cleanAadhaar.slice(0, 4)} ${cleanAadhaar.slice(4, 8)} ${cleanAadhaar.slice(8, 12)}`
          : requestDetails.proposedValue;
        updateData.aadhaarNumber = cleanAadhaar;
        updateData.aadhaarMasked = formatted;
        updateData.aadhaarVerified = true;
        updateData.aadhaarVerifiedAt = new Date();
      } else if (requestDetails.correctionType === 'NAME') {
        updateData.name = requestDetails.proposedValue;
      } else if (requestDetails.correctionType === 'DOB') {
        updateData.dob = new Date(requestDetails.proposedValue);
      }

      await prisma.user.update({
        where: { id: bgaId },
        data: updateData,
      });
    }

    // Log the review decision
    await logAudit(
      bgaId,
      bga.email,
      Role.BGA,
      isApprove ? 'IDENTITY_CORRECTION_APPROVED' : 'IDENTITY_CORRECTION_REJECTED',
      'IDENTITY_CORRECTION',
      corrId,
      {
        ...requestDetails,
        status: isApprove ? 'APPROVED' : 'REJECTED',
        reviewedById: req.user!.id,
        reviewedAt: new Date(),
        adminRemarks: remarks || (isApprove ? 'Approved by Admin' : 'Rejected by Admin'),
      },
      req.ip
    );

    await createNotification(
      bgaId,
      isApprove ? 'Identity Correction Approved' : 'Identity Correction Rejected',
      isApprove
        ? `Your request to correct ${requestDetails.correctionType || 'identity details'} to ${requestDetails.proposedValue} has been approved by Admin.`
        : `Your identity correction request was rejected. Remarks: ${remarks || 'Supporting documentation did not meet verification criteria.'}`,
      isApprove ? 'SUCCESS' : 'WARNING',
      '/bga/profile'
    );

    res.json({ message: `Identity correction ${action.toLowerCase()}d successfully` });
  } catch (error) {
    console.error('Failed to review identity correction:', error);
    res.status(500).json({ error: 'Failed to process identity correction review' });
  }
});

// 15. SMTP Diagnostic & Testing Routes
router.get('/smtp-status', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const status = await verifySmtpConnection();
    res.json({
      configured: true,
      sender: ADMIN_ALERT_EMAIL,
      ...status,
    });
  } catch (err: any) {
    res.status(500).json({ configured: false, error: err?.message || 'SMTP check failed' });
  }
});

router.post('/send-test-email', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const targetEmail = req.body.email || req.user?.email || ADMIN_ALERT_EMAIL;
    const result = await sendEmail({
      to: targetEmail,
      subject: `[SMTP Test] Atriowings Enterprise Nodemailer Verification`,
      html: `
        <div style="font-family: sans-serif; padding: 20px; color: #0f172a;">
          <h2 style="color: #4f46e5;">SMTP Nodemailer Test Successful!</h2>
          <p>This email confirms that the SMTP integration for <strong>${ADMIN_ALERT_EMAIL}</strong> using Nodemailer is working properly.</p>
          <p><strong>Timestamp:</strong> ${new Date().toISOString()}</p>
          <p><strong>Server:</strong> smtp.gmail.com</p>
          <p><strong>Recipient:</strong> ${targetEmail}</p>
        </div>
      `,
    });

    if (result.success) {
      res.json({ success: true, message: `Test email dispatched to ${targetEmail}`, messageId: result.messageId });
    } else {
      res.status(500).json({ success: false, error: result.error });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to dispatch test email' });
  }
});

// ==========================================
// 15. Admin Commission Configuration Management (Section 8)
// ==========================================

// GET all commission configurations
router.get('/commission-configs', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const configs = await prisma.commissionRateConfig.findMany({
      include: {
        client: { select: { id: true, clientName: true, businessName: true, mobile: true, email: true } },
        project: { select: { id: true, projectNumber: true, serviceCategory: true, status: true, approvedScope: true } },
        bga: { select: { id: true, name: true, email: true } },
        history: {
          orderBy: { createdAt: 'desc' },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    res.json({ configs });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch commission configurations' });
  }
});

// POST create or upsert a commission configuration
router.post('/commission-configs', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { clientId, projectId, bgaId, commissionPercentage, effectiveDate, expiryDate, internalNotes } = req.body;

    if (!clientId) {
      res.status(400).json({ error: 'Client selection is required' });
      return;
    }

    const percentage = parseFloat(commissionPercentage);
    if (isNaN(percentage) || percentage <= 0 || percentage > 100) {
      res.status(400).json({ error: 'Commission percentage must be a valid positive number between 0.1% and 100%.' });
      return;
    }

    // Check if configuration already exists for this (clientId, projectId)
    const existing = await prisma.commissionRateConfig.findFirst({
      where: {
        clientId,
        projectId: projectId || null,
      },
    });

    let config;
    if (existing) {
      // Record history
      await prisma.commissionRateHistory.create({
        data: {
          configId: existing.id,
          clientId,
          projectId: projectId || null,
          previousRate: existing.commissionPercentage,
          newRate: percentage,
          changedById: req.user!.id,
          changedByName: req.user!.name,
          reason: internalNotes || 'Commission percentage updated by Admin',
        },
      });

      config = await prisma.commissionRateConfig.update({
        where: { id: existing.id },
        data: {
          bgaId: bgaId || existing.bgaId,
          commissionPercentage: percentage,
          effectiveDate: effectiveDate ? new Date(effectiveDate) : existing.effectiveDate,
          expiryDate: expiryDate ? new Date(expiryDate) : null,
          internalNotes: internalNotes || existing.internalNotes,
          status: 'ACTIVE',
          updatedById: req.user!.id,
        },
      });
    } else {
      config = await prisma.commissionRateConfig.create({
        data: {
          clientId,
          projectId: projectId || null,
          bgaId: bgaId || null,
          commissionPercentage: percentage,
          effectiveDate: effectiveDate ? new Date(effectiveDate) : new Date(),
          expiryDate: expiryDate ? new Date(expiryDate) : null,
          internalNotes: internalNotes || null,
          status: 'ACTIVE',
          createdById: req.user!.id,
          updatedById: req.user!.id,
        },
      });

      // Initial history entry
      await prisma.commissionRateHistory.create({
        data: {
          configId: config.id,
          clientId,
          projectId: projectId || null,
          previousRate: null,
          newRate: percentage,
          changedById: req.user!.id,
          changedByName: req.user!.name,
          reason: internalNotes || 'Initial commission rate configuration established',
        },
      });
    }

    await logAudit(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      existing ? 'COMMISSION_CONFIG_UPDATED' : 'COMMISSION_CONFIG_CREATED',
      'COMMISSION_CONFIG',
      config.id,
      { clientId, projectId, percentage },
      req.ip
    );

    appCache.invalidatePrefix('admin:');
    appCache.invalidatePrefix('accounts:');

    res.status(201).json({ message: 'Commission configuration saved successfully', config });
  } catch (error) {
    console.error('Config save error:', error);
    res.status(500).json({ error: 'Failed to save commission configuration' });
  }
});

// PUT update an existing commission configuration (REQUIRES MANDATORY REASON)
router.put('/commission-configs/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { commissionPercentage, reason, effectiveDate, expiryDate, internalNotes, status } = req.body;

    if (!reason || !reason.trim()) {
      res.status(400).json({ error: 'A mandatory reason is required to modify an established commission rate.' });
      return;
    }

    const percentage = parseFloat(commissionPercentage);
    if (isNaN(percentage) || percentage <= 0 || percentage > 100) {
      res.status(400).json({ error: 'Commission percentage must be a valid positive number between 0.1% and 100%.' });
      return;
    }

    const existing = await prisma.commissionRateConfig.findUnique({
      where: { id },
      include: { client: true, project: true },
    });

    if (!existing) {
      res.status(404).json({ error: 'Commission configuration not found' });
      return;
    }

    // Record immutable audit history
    await prisma.commissionRateHistory.create({
      data: {
        configId: existing.id,
        clientId: existing.clientId,
        projectId: existing.projectId,
        previousRate: existing.commissionPercentage,
        newRate: percentage,
        changedById: req.user!.id,
        changedByName: req.user!.name,
        reason: reason.trim(),
      },
    });

    const updated = await prisma.commissionRateConfig.update({
      where: { id },
      data: {
        commissionPercentage: percentage,
        effectiveDate: effectiveDate ? new Date(effectiveDate) : existing.effectiveDate,
        expiryDate: expiryDate ? new Date(expiryDate) : existing.expiryDate,
        internalNotes: internalNotes ? internalNotes.trim() : existing.internalNotes,
        status: status || existing.status,
        updatedById: req.user!.id,
      },
    });

    await logAudit(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      'COMMISSION_CONFIG_RATE_MODIFIED',
      'COMMISSION_CONFIG',
      id,
      { previousRate: existing.commissionPercentage, newRate: percentage, reason: reason.trim() },
      req.ip
    );

    appCache.invalidatePrefix('admin:');
    appCache.invalidatePrefix('accounts:');

    res.json({ message: 'Commission rate updated and audit recorded successfully', config: updated });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update commission configuration' });
  }
});

// GET Commission Rate Audit History
router.get('/commission-configs/history', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const history = await prisma.commissionRateHistory.findMany({
      include: {
        client: { select: { id: true, clientName: true, businessName: true } },
        project: { select: { id: true, projectNumber: true, serviceCategory: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    res.json({ history });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch commission rate history' });
  }
});

// 16. Commission Range Configuration Management (Public Ranges)
router.get('/commission-ranges', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const ranges = await prisma.commissionRangeConfig.findMany({
      orderBy: { serviceCategory: 'asc' },
    });
    res.json({ ranges });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch commission ranges' });
  }
});

router.put('/commission-ranges', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { serviceCategory, minPercentage, maxPercentage, status, effectiveDate } = req.body;

    if (!serviceCategory) {
      res.status(400).json({ error: 'Service category is required' });
      return;
    }

    const min = parseFloat(minPercentage);
    const max = parseFloat(maxPercentage);

    if (isNaN(min) || isNaN(max) || min < 0 || max < 0 || max > 100) {
      res.status(400).json({ error: 'Min and Max percentages must be valid numbers between 0 and 100' });
      return;
    }

    if (min > max) {
      res.status(400).json({ error: 'Minimum percentage must be less than or equal to maximum percentage' });
      return;
    }

    const updated = await prisma.commissionRangeConfig.upsert({
      where: { serviceCategory },
      update: {
        minPercentage: min,
        maxPercentage: max,
        status: status || 'ACTIVE',
        effectiveDate: effectiveDate ? new Date(effectiveDate) : new Date(),
        updatedById: req.user!.id,
        updatedByName: req.user!.name,
      },
      create: {
        serviceCategory,
        minPercentage: min,
        maxPercentage: max,
        status: status || 'ACTIVE',
        effectiveDate: effectiveDate ? new Date(effectiveDate) : new Date(),
        updatedById: req.user!.id,
        updatedByName: req.user!.name,
      },
    });

    appCache.invalidatePrefix('public:');
    appCache.invalidatePrefix('admin:');

    await logAudit(
      req.user!.id,
      req.user!.email,
      req.user!.role,
      'UPDATE_COMMISSION_RANGE',
      'COMMISSION_RANGE',
      updated.id,
      { serviceCategory, minPercentage: min, maxPercentage: max, status },
      req.ip
    );

    res.json({ message: 'Commission range updated successfully', range: updated });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to update commission range' });
  }
});

export default router;

